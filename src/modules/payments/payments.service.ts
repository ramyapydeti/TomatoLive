import { z } from 'zod';
import { env } from '../../config/env';
import { withTransaction } from '../../config/db';
import { AppError } from '../../common/errors';
import {
  parseSignatureHeader,
  sha256Hex,
  verifyWebhookSignature,
} from '../../common/utils/crypto';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().int().min(0),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;

export async function processPaymentWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
) {
  if (!signatureHeader) {
    throw new AppError(
      401,
      'WEBHOOK_SIGNATURE_MISSING',
      'Missing X-Signature header',
    );
  }

  const parsedSig = parseSignatureHeader(signatureHeader);
  if (!parsedSig) {
    throw new AppError(
      401,
      'WEBHOOK_SIGNATURE_INVALID',
      'Malformed X-Signature header',
    );
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const ageSeconds = Math.abs(nowSeconds - parsedSig.timestamp);
  if (ageSeconds > env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_INVALID',
      'Webhook timestamp is outside the allowed tolerance window',
    );
  }

  const validSignature = verifyWebhookSignature(
    env.PAYMENT_WEBHOOK_SECRET,
    parsedSig.timestamp,
    rawBody,
    parsedSig.signature,
  );
  if (!validSignature) {
    throw new AppError(
      401,
      'WEBHOOK_SIGNATURE_INVALID',
      'Webhook HMAC signature verification failed',
    );
  }

  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
  }

  const parsedPayload = paymentWebhookSchema.safeParse(jsonBody);
  if (!parsedPayload.success) {
    throw parsedPayload.error;
  }

  const payload = parsedPayload.data;
  const payloadHash = sha256Hex(rawBody);

  return withTransaction(async (client) => {
    // Lock order row first to serialize payment events for this order.
    const orderRes = await client.query<{
      id: string;
      status: string;
      payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_REQUIRED';
      total: number;
    }>(
      `SELECT id, status, payment_status, total
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [payload.data.order_id],
    );

    if (orderRes.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for payment event');
    }
    const order = orderRes.rows[0];

    // Check idempotency BEFORE mutating state.
    const dupRes = await client.query<{ id: string }>(
      `SELECT id FROM payment_events WHERE event_id = $1`,
      [payload.id],
    );
    if ((dupRes.rowCount ?? 0) > 0) {
      return {
        received: true,
        duplicate: true,
        order_id: order.id,
        payment_status: order.payment_status,
      };
    }

    // Amount must exactly match order total.
    if (payload.data.amount !== order.total) {
      throw new AppError(
        400,
        'PAYMENT_AMOUNT_MISMATCH',
        `Payment amount ${payload.data.amount} does not match order total ${order.total}`,
      );
    }

    // Record event atomically with payment/order updates.
    await client.query(
      `INSERT INTO payment_events (
         event_id, event_type, order_id, amount, signature_timestamp, payload_hash
       )
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        payload.id,
        payload.type,
        order.id,
        payload.data.amount,
        parsedSig.timestamp,
        payloadHash,
      ],
    );

    const paymentRes = await client.query<{
      status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_REQUIRED';
    }>(
      `SELECT status FROM payments WHERE order_id = $1 FOR UPDATE`,
      [order.id],
    );
    const currentPaymentStatus = paymentRes.rows[0]?.status ?? order.payment_status;
    let nextStatus = currentPaymentStatus;

    if (payload.type === 'payment.succeeded') {
      if (order.status === 'CANCELLED') {
        // Never reopen a cancelled order; flag payment for refund.
        nextStatus = 'REFUND_REQUIRED';
        await client.query(
          `INSERT INTO payments (order_id, amount, status, refund_flagged_at, updated_at)
           VALUES ($1, $2, 'REFUND_REQUIRED', clock_timestamp(), clock_timestamp())
           ON CONFLICT (order_id) DO UPDATE
           SET status = 'REFUND_REQUIRED',
               refund_flagged_at = COALESCE(payments.refund_flagged_at, clock_timestamp()),
               updated_at = clock_timestamp()`,
          [order.id, order.total],
        );
      } else {
        nextStatus = 'PAID';
        await client.query(
          `INSERT INTO payments (order_id, amount, status, updated_at)
           VALUES ($1, $2, 'PAID', clock_timestamp())
           ON CONFLICT (order_id) DO UPDATE
           SET status = CASE
                 WHEN payments.status = 'REFUND_REQUIRED' THEN 'REFUND_REQUIRED'
                 ELSE 'PAID'
               END,
               updated_at = clock_timestamp()`,
          [order.id, order.total],
        );
      }
    } else if (payload.type === 'payment.failed') {
      // A later failed event must NEVER undo a successful payment or refund flag.
      if (currentPaymentStatus === 'PAID' || currentPaymentStatus === 'REFUND_REQUIRED') {
        nextStatus = currentPaymentStatus;
      } else {
        nextStatus = 'FAILED';
        await client.query(
          `INSERT INTO payments (order_id, amount, status, updated_at)
           VALUES ($1, $2, 'FAILED', clock_timestamp())
           ON CONFLICT (order_id) DO UPDATE
           SET status = CASE
                 WHEN payments.status IN ('PAID', 'REFUND_REQUIRED') THEN payments.status
                 ELSE 'FAILED'
               END,
               updated_at = clock_timestamp()`,
          [order.id, order.total],
        );
      }
    }

    if (nextStatus !== order.payment_status) {
      await client.query(
        `UPDATE orders
         SET payment_status = $1,
             updated_at = clock_timestamp()
         WHERE id = $2`,
        [nextStatus, order.id],
      );
    }

    return {
      received: true,
      duplicate: false,
      order_id: order.id,
      payment_status: nextStatus,
    };
  });
}
