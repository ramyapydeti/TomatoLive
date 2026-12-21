import crypto from 'crypto';

/**
 * Deterministic JSON serialization (sorted object keys recursively)
 * so logically identical JSON payloads produce the same SHA-256 hash.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const pairs = sortedKeys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer | string,
): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBody);
  return hmac.digest('hex');
}

export function parseSignatureHeader(
  headerValue: string,
): { timestamp: number; signature: string } | null {
  const parts = headerValue.split(',').map((p) => p.trim());
  let timestampRaw: string | undefined;
  let signature: string | undefined;

  for (const part of parts) {
    if (part.startsWith('t=')) {
      timestampRaw = part.slice(2).trim();
    } else if (part.startsWith('v1=')) {
      signature = part.slice(3).trim();
    }
  }

  if (!timestampRaw || !signature) return null;
  if (!/^\d+$/.test(timestampRaw)) return null;
  if (!/^[a-fA-F0-9]{64}$/.test(signature)) return null;

  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return null;

  return { timestamp, signature: signature.toLowerCase() };
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
  providedSignatureHex: string,
): boolean {
  const expectedHex = computeWebhookSignature(secret, timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedSignatureHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
