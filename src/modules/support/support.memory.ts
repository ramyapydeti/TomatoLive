import { ensureRedisConnected, redis, redisKey } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
  order_id?: string | null;
  timestamp: string;
}

export function conversationKey(customerId: string): string {
  return redisKey(`support:conv:${customerId}`);
}

function sanitizeMessageText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .slice(0, env.SUPPORT_MAX_MESSAGE_LENGTH);
}

/**
 * Retrieve short customer-isolated conversation history from Redis.
 */
export async function getConversationHistory(
  customerId: string,
  limit: number = env.SUPPORT_HISTORY_LIMIT,
): Promise<ConversationMessage[]> {
  try {
    await ensureRedisConnected(redis);
    const raw = await redis.get(conversationKey(customerId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as ConversationMessage[]).slice(-limit);
  } catch (err) {
    logger.warn({ err }, 'Failed to read support conversation history');
    return [];
  }
}

/**
 * Append user & assistant turn to customer-isolated conversation history with TTL.
 */
export async function appendConversationTurn(
  customerId: string,
  userMessage: string,
  assistantMessage: string,
  orderId: string | null,
  limit: number = env.SUPPORT_HISTORY_LIMIT,
  ttlSeconds: number = env.SUPPORT_CONVERSATION_TTL_SECONDS,
): Promise<void> {
  try {
    await ensureRedisConnected(redis);
    const existing = await getConversationHistory(customerId, limit);
    const nowIso = new Date().toISOString();
    const updated: ConversationMessage[] = [
      ...existing,
      {
        role: 'user' as const,
        content: sanitizeMessageText(userMessage),
        order_id: orderId,
        timestamp: nowIso,
      },
      {
        role: 'assistant' as const,
        content: sanitizeMessageText(assistantMessage),
        order_id: orderId,
        timestamp: nowIso,
      },
    ].slice(-limit);

    await redis.set(
      conversationKey(customerId),
      JSON.stringify(updated),
      'EX',
      ttlSeconds,
    );
  } catch (err) {
    logger.warn({ err }, 'Failed to save support conversation history');
  }
}

export function findLastReferencedOrderId(
  history: ConversationMessage[],
): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const id = history[i]?.order_id;
    if (typeof id === 'string' && id.length > 0) {
      return id;
    }
  }
  return null;
}
