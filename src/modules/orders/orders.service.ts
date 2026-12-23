import { pool, withTransaction } from '../../config/db';
import { AppError } from '../../common/errors';
import { AuthUser } from '../../common/middleware/auth';
import { canonicalJsonStringify, sha256Hex } from '../../common/utils/crypto';
import {
  clearEtaThrottle,
  publishTrackingEvent,
} from '../tracking/tracking.events';
import { logger } from '../../config/logger';
import { retryExhaustedOrders } from '../dispatch/dispatch.service';
import {
  CreateOrderInput,
  OrderStatus,
  UpdateOrderStatusInput,
} from './orders.schema';
import { isValidOrderTransition } from './stateMachine';

interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_REQUIRED';
  total: number;
  delivery_lat: number | null;
  delivery_lng: number | null;
  idempotency_key: string | null;
  idempotency_request_hash: string | null;
  dispatch_status: string;
  dispatch_round: number;
  placed_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function serializeOrder(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    total: row.total,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    dispatch_status: row.dispatch_status,
    dispatch_round: row.dispatch_round,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    updated_at: row.updated_at,
  };
}

export async function createOrder(
  user: AuthUser,
  input: CreateOrderInput,
  idempotencyKey?: string,
) {
  if (user.role !== 'CUSTOMER') {
    throw new AppError(403, 'FORBIDDEN', 'Only customers can create orders');
  }

  const trimmedKey = idempotencyKey?.trim() || null;
  const requestHash = trimmedKey
    ? sha256Hex(canonicalJsonStringify(input))
    : null;

  const findExistingByKey = async () => {
    if (!trimmedKey) return null;
    const res = await pool.query<OrderRow>(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [user.actor_id, trimmedKey],
    );
    return res.rows[0] ?? null;
  };

  if (trimmedKey) {
    const existing = await findExistingByKey();
    if (existing) {
      if (existing.idempotency_request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return { order: serializeOrder(existing), replayed: true };
    }
  }

  try {
    const created = await withTransaction(async (client) => {
      const custRes = await client.query<{
        id: string;
        default_lat: number | null;
        default_lng: number | null;
      }>(`SELECT id, default_lat, default_lng FROM customers WHERE id = $1`, [
        user.actor_id,
      ]);
      if (custRes.rowCount === 0) {
        throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer account not found');
      }

      const restRes = await client.query<{ id: string }>(
        `SELECT id FROM restaurants WHERE id = $1`,
        [input.restaurant_id],
      );
      if (restRes.rowCount === 0) {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }

      const deliveryLat = input.delivery_lat ?? custRes.rows[0].default_lat;
      const deliveryLng = input.delivery_lng ?? custRes.rows[0].default_lng;

      const orderRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status, total,
           delivery_lat, delivery_lng, idempotency_key, idempotency_request_hash
         )
         VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          user.actor_id,
          input.restaurant_id,
          input.total,
          deliveryLat,
          deliveryLng,
          trimmedKey,
          requestHash,
        ],
      );
      const order = orderRes.rows[0];

      await client.query(
        `INSERT INTO payments (order_id, amount, status)
         VALUES ($1, $2, 'PENDING')`,
        [order.id, order.total],
      );

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_user_id, reason)
         VALUES ($1, NULL, 'PLACED', $2, 'Order placed')`,
        [order.id, user.sub],
      );

      return order;
    });

    return { order: serializeOrder(created), replayed: false };
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    // Concurrent duplicate insert with the same Idempotency-Key
    if (pgErr.code === '23505' && trimmedKey) {
      const existing = await findExistingByKey();
      if (existing) {
        if (existing.idempotency_request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency-Key was already used with a different request payload',
          );
        }
        return { order: serializeOrder(existing), replayed: true };
      }
    }
    throw err;
  }
}

export async function getOrderById(user: AuthUser, orderId: string) {
  const res = await pool.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [
    orderId,
  ]);
  if (res.rowCount === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const order = res.rows[0];

  const allowed =
    user.role === 'ADMIN' ||
    (user.role === 'CUSTOMER' && order.customer_id === user.actor_id) ||
    (user.role === 'RESTAURANT' && order.restaurant_id === user.actor_id) ||
    (user.role === 'RIDER' && order.assigned_rider_id === user.actor_id);

  if (!allowed) {
    throw new AppError(403, 'FORBIDDEN', 'You are not allowed to view this order');
  }

  return serializeOrder(order);
}

export async function updateOrderStatus(
  user: AuthUser,
  orderId: string,
  input: UpdateOrderStatusInput,
) {
  const updated = await withTransaction(async (client) => {
    // Lock order row first (strict lock order: orders -> dispatch_offers -> riders)
    const orderRes = await client.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    if (orderRes.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = orderRes.rows[0];
    const target = input.status;

    // Strict state machine for ALL roles, including ADMIN.
    if (!isValidOrderTransition(order.status, target)) {
      throw new AppError(
        409,
        'INVALID_ORDER_TRANSITION',
        `Illegal order transition from ${order.status} to ${target}`,
      );
    }

    // Role & ownership authorization
    if (user.role === 'CUSTOMER') {
      if (order.customer_id !== user.actor_id) {
        throw new AppError(403, 'FORBIDDEN', 'Order does not belong to this customer');
      }
      if (target !== 'CANCELLED' || order.status !== 'PLACED') {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Customers may only cancel orders while status is PLACED',
        );
      }
    } else if (user.role === 'RESTAURANT') {
      if (order.restaurant_id !== user.actor_id) {
        throw new AppError(403, 'FORBIDDEN', 'Order does not belong to this restaurant');
      }
      if (!['ACCEPTED', 'READY', 'CANCELLED'].includes(target)) {
        throw new AppError(
          403,
          'FORBIDDEN',
          `Restaurants cannot transition orders to ${target}`,
        );
      }
    } else if (user.role === 'RIDER') {
      if (order.assigned_rider_id !== user.actor_id) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Only the assigned rider can update this order',
        );
      }
      if (!['PICKED_UP', 'DELIVERED'].includes(target)) {
        throw new AppError(
          403,
          'FORBIDDEN',
          `Riders cannot transition orders to ${target}`,
        );
      }
    }

    // Transition-specific invariants
    if (target === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment succeeds',
      );
    }

    if (target === 'PICKED_UP' && !order.assigned_rider_id) {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        'Order cannot be marked PICKED_UP without an assigned rider',
      );
    }

    let nextDispatchStatus = order.dispatch_status;
    let nextDispatchRound = order.dispatch_round;

    if (target === 'READY') {
      // Transactional outbox: dispatch MUST NEVER run inside this HTTP request.
      nextDispatchStatus = 'QUEUED';
      nextDispatchRound = order.dispatch_round + 1;

      await client.query(
        `INSERT INTO dispatch_outbox (order_id, dispatch_round, payload, status)
         VALUES ($1, $2, $3::jsonb, 'PENDING')`,
        [
          order.id,
          nextDispatchRound,
          JSON.stringify({
            order_id: order.id,
            restaurant_id: order.restaurant_id,
            dispatch_round: nextDispatchRound,
            reason: 'ORDER_READY',
          }),
        ],
      );
    }

    if (target === 'CANCELLED') {
      // Lock and cancel any pending or unpicked accepted offers
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = COALESCE(responded_at, clock_timestamp())
         WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
        [order.id],
      );

      // Release rider capacity if a rider was assigned (strict lock order: riders last)
      if (order.assigned_rider_id) {
        await client.query(
          `SELECT id FROM riders WHERE id = $1 FOR UPDATE`,
          [order.assigned_rider_id],
        );
        await client.query(
          `UPDATE riders
           SET active_orders_count = GREATEST(active_orders_count - 1, 0)
           WHERE id = $1`,
          [order.assigned_rider_id],
        );
      }
    }

    if (target === 'DELIVERED' && order.assigned_rider_id) {
      await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [
        order.assigned_rider_id,
      ]);
      await client.query(
        `UPDATE riders
         SET active_orders_count = GREATEST(active_orders_count - 1, 0)
         WHERE id = $1`,
        [order.assigned_rider_id],
      );
    }

    const timestampColumn =
      target === 'ACCEPTED'
        ? 'accepted_at'
        : target === 'READY'
          ? 'ready_at'
          : target === 'PICKED_UP'
            ? 'picked_up_at'
            : target === 'DELIVERED'
              ? 'delivered_at'
              : target === 'CANCELLED'
                ? 'cancelled_at'
                : null;

    const updateSql = timestampColumn
      ? `UPDATE orders
         SET status = $1,
             dispatch_status = $2,
             dispatch_round = $3,
             ${timestampColumn} = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE id = $4
         RETURNING *`
      : `UPDATE orders
         SET status = $1,
             dispatch_status = $2,
             dispatch_round = $3,
             updated_at = clock_timestamp()
         WHERE id = $4
         RETURNING *`;

    const updatedRes = await client.query<OrderRow>(updateSql, [
      target,
      nextDispatchStatus,
      nextDispatchRound,
      order.id,
    ]);

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_user_id, reason)
       VALUES ($1, $2, $3, $4, $5)`,
      [order.id, order.status, target, user.sub, input.reason ?? null],
    );

    return updatedRes.rows[0];
  });

  // Publish SSE tracking events ONLY after PostgreSQL transaction commits.
  const eventTimestamp = updated.updated_at.toISOString();
  await publishTrackingEvent(updated.id, 'order_status', {
    order_id: updated.id,
    status: updated.status,
    assigned_rider_id: updated.assigned_rider_id,
    timestamp: eventTimestamp,
  });

  if (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') {
    clearEtaThrottle(updated.id);
    const completedAt =
      updated.delivered_at ?? updated.cancelled_at ?? updated.updated_at;
    await publishTrackingEvent(updated.id, 'order_completed', {
      order_id: updated.id,
      status: updated.status,
      completed_at: completedAt.toISOString(),
      timestamp: eventTimestamp,
    });

    // If a rider's capacity was freed, run a bounded PostgreSQL-only check for
    // EXHAUSTED orders whose scheduled backoff (next_retry_at) is already due.
    // Preserves exponential backoff and never dispatches synchronously.
    if (updated.assigned_rider_id) {
      await retryExhaustedOrders().catch((err) => {
        logger.warn(
          { err, orderId: updated.id },
          'Failed to check due exhausted orders after capacity release',
        );
      });
    }
  }

  return serializeOrder(updated);
}
