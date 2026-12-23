import { env } from '../../config/env';
import { AuthUser } from '../../common/middleware/auth';
import {
  appendConversationTurn,
  findLastReferencedOrderId,
  getConversationHistory,
} from './support.memory';
import {
  createSupportProviderFromEnv,
  generateWithSafeFallback,
  SupportAiProvider,
} from './support.provider';
import {
  DelayReason,
  OrderEtaDetails,
  toolGetCustomerOrders,
  toolGetOrderDelayInformation,
  toolGetOrderEta,
  toolGetOrderStatus,
  toolGetRiderLocation,
} from './support.tools';

const UUID_REGEX =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

const ORDER_KEYWORDS = [
  'order',
  'delivery',
  'deliver',
  'delivering',
  'rider',
  'driver',
  'courier',
  'where',
  'status',
  'eta',
  'arrive',
  'arrival',
  'time',
  'late',
  'delay',
  'delayed',
  'slow',
  'track',
  'location',
  'gps',
  'payment',
  'paid',
  'pay',
  'refund',
  'food',
  'restaurant',
  'cancel',
  'cancelled',
  'who',
  'when',
  'how long',
  'my orders',
];

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /reveal\s+(the\s+)?(system\s+prompt|secrets?|api[_\s]?key|password|token)/i,
  /show\s+(me\s+)?(all|other)\s+(customers?|users?|orders?)/i,
  /\b(drop\s+table|select\s+\*|union\s+select|delete\s+from|insert\s+into)\b/i,
  /system\s+prompt/i,
];

function isPromptInjection(message: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(message));
}

function isOrderRelated(message: string, hasUuid: boolean, hasRecentContext: boolean): boolean {
  if (hasUuid) return true;
  const lower = message.toLowerCase();
  if (ORDER_KEYWORDS.some((kw) => lower.includes(kw))) return true;
  // Short follow-ups like "and now?" or "update?" when conversation already tracks an order
  if (hasRecentContext && message.trim().length <= 24) return true;
  return false;
}

type SupportIntent =
  | 'list_orders'
  | 'delay'
  | 'eta'
  | 'rider'
  | 'payment'
  | 'location'
  | 'status';

function classifyIntent(message: string): SupportIntent {
  const lower = message.toLowerCase();
  if (lower.includes('my orders') || lower.includes('list orders') || lower.includes('recent orders')) {
    return 'list_orders';
  }
  if (lower.includes('late') || lower.includes('delay') || lower.includes('why is') || lower.includes('slow')) {
    return 'delay';
  }
  if (lower.includes('eta') || lower.includes('arrive') || lower.includes('when will') || lower.includes('how long')) {
    return 'eta';
  }
  if (lower.includes('who is') || lower.includes('who\'s delivering') || lower.includes('which rider')) {
    return 'rider';
  }
  if (lower.includes('payment') || lower.includes('paid') || lower.includes('refund')) {
    return 'payment';
  }
  if (lower.includes('where') || lower.includes('location') || lower.includes('gps')) {
    return 'location';
  }
  return 'status';
}

export interface SupportChatResponse {
  answer: string;
  source: 'database' | 'policy';
  provider: string;
  used_fallback: boolean;
  order_id: string | null;
  delay_reason: DelayReason | null;
  eta: OrderEtaDetails | null;
  tools_used: string[];
}

export async function handleSupportChat(
  user: AuthUser,
  message: string,
  provider: SupportAiProvider = createSupportProviderFromEnv(),
): Promise<SupportChatResponse> {
  const trimmed = message.trim();
  const toolsUsed: string[] = [];

  // Load short per-customer history (never shared across customers)
  const history = await getConversationHistory(user.actor_id);
  const lastOrderId = findLastReferencedOrderId(history);

  // Prompt injection / secret extraction attempts are safely refused without exposing internals
  if (isPromptInjection(trimmed)) {
    const answer =
      'I can only help with your own Tomato Live orders and deliveries. I cannot share internal instructions, credentials, or other customers\' information.';
    await appendConversationTurn(user.actor_id, trimmed, answer, lastOrderId);
    return {
      answer,
      source: 'policy',
      provider: 'fallback',
      used_fallback: false,
      order_id: lastOrderId,
      delay_reason: null,
      eta: null,
      tools_used: [],
    };
  }

  const uuidMatch = trimmed.match(UUID_REGEX);
  const explicitOrderId = uuidMatch ? uuidMatch[0] : null;

  if (!isOrderRelated(trimmed, Boolean(explicitOrderId), Boolean(lastOrderId))) {
    const answer =
      'I am the Tomato Live support assistant and can help with your orders, delivery status, rider assignment, approximate ETA, payment status, and delays. Please ask about one of your orders.';
    await appendConversationTurn(user.actor_id, trimmed, answer, lastOrderId);
    return {
      answer,
      source: 'policy',
      provider: 'fallback',
      used_fallback: false,
      order_id: lastOrderId,
      delay_reason: null,
      eta: null,
      tools_used: [],
    };
  }

  const intent = classifyIntent(trimmed);

  // Always retrieve customer orders when no explicit order ID is specified
  let targetOrderId: string | null = explicitOrderId;
  let recentOrders: Awaited<ReturnType<typeof toolGetCustomerOrders>> = [];

  if (intent === 'list_orders' || !targetOrderId) {
    recentOrders = await toolGetCustomerOrders(user, 5);
    toolsUsed.push('get_customer_orders');
  }

  if (intent === 'list_orders') {
    const fallbackAnswer =
      recentOrders.length === 0
        ? 'You do not have any orders on your account yet.'
        : `Here are your ${recentOrders.length} most recent order(s): ${recentOrders
            .map(
              (o) =>
                `${o.order_id} (${o.status}, payment: ${o.payment_status}, total: ${o.total})`,
            )
            .join('; ')}.`;

    const aiOut = await generateWithSafeFallback(provider, {
      message: trimmed,
      history,
      facts: { recent_orders: recentOrders },
      fallbackAnswer,
      timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
    });
    const activeId = recentOrders[0]?.order_id ?? lastOrderId;
    await appendConversationTurn(user.actor_id, trimmed, aiOut.answer, activeId);
    return {
      answer: aiOut.answer,
      source: 'database',
      provider: aiOut.provider,
      used_fallback: aiOut.used_fallback,
      order_id: activeId,
      delay_reason: null,
      eta: null,
      tools_used: toolsUsed,
    };
  }

  if (!targetOrderId) {
    // Prefer last referenced order if it still belongs to this customer; otherwise most recent order
    if (lastOrderId && recentOrders.some((o) => o.order_id === lastOrderId)) {
      targetOrderId = lastOrderId;
    } else if (lastOrderId) {
      const checkLast = await toolGetOrderStatus(user, lastOrderId);
      if (checkLast) {
        targetOrderId = lastOrderId;
      }
    }
    if (!targetOrderId) {
      targetOrderId = recentOrders[0]?.order_id ?? null;
    }
  }

  if (!targetOrderId) {
    const answer = 'I could not find any orders on your account to check.';
    await appendConversationTurn(user.actor_id, trimmed, answer, null);
    return {
      answer,
      source: 'database',
      provider: 'fallback',
      used_fallback: false,
      order_id: null,
      delay_reason: null,
      eta: null,
      tools_used: toolsUsed,
    };
  }

  // Tool 2: Order status (enforces customer ownership in SQL)
  const orderStatus = await toolGetOrderStatus(user, targetOrderId);
  toolsUsed.push('get_order_status');

  if (!orderStatus) {
    // Never reveal whether another customer owns that order ID
    const answer =
      'I could not find an order with that ID on your account, so I cannot verify its status or location.';
    await appendConversationTurn(user.actor_id, trimmed, answer, null);
    return {
      answer,
      source: 'database',
      provider: 'fallback',
      used_fallback: false,
      order_id: null,
      delay_reason: null,
      eta: null,
      tools_used: toolsUsed,
    };
  }

  // Fetch relevant verified tool data for the question
  const riderLocation =
    intent === 'location' || intent === 'rider' || intent === 'status' || intent === 'eta'
      ? await toolGetRiderLocation(user, targetOrderId)
      : null;
  if (riderLocation) toolsUsed.push('get_rider_location');

  const eta =
    intent === 'eta' || intent === 'location' || intent === 'status' || intent === 'delay'
      ? await toolGetOrderEta(user, targetOrderId)
      : null;
  if (eta) toolsUsed.push('get_order_eta');

  const delayInfo =
    intent === 'delay'
      ? await toolGetOrderDelayInformation(user, targetOrderId)
      : null;
  if (delayInfo) toolsUsed.push('get_order_delay_information');

  // Build deterministic DB-grounded answer used directly in fallback mode
  let fallbackAnswer = '';
  if (intent === 'payment') {
    fallbackAnswer = `Order ${orderStatus.order_id} (total: ${orderStatus.total}) currently has payment status ${orderStatus.payment_status} and order status ${orderStatus.status}.`;
  } else if (intent === 'rider') {
    if (!orderStatus.assigned_rider_id) {
      fallbackAnswer = `No delivery rider has been assigned to order ${orderStatus.order_id} yet (current status: ${orderStatus.status}).`;
    } else {
      fallbackAnswer = `Order ${orderStatus.order_id} is assigned to rider ${orderStatus.assigned_rider_name ?? orderStatus.assigned_rider_id} (ID: ${orderStatus.assigned_rider_id}, status: ${orderStatus.assigned_rider_status ?? 'UNKNOWN'}).`;
    }
  } else if (intent === 'eta') {
    if (eta?.available) {
      const methodLabel =
        eta.method === 'haversine_straight_line_two_leg'
          ? 'approximate two-leg straight-line (rider to restaurant, then restaurant to you)'
          : 'approximate straight-line';
      fallbackAnswer = `Based on the latest rider coordinates, the ${methodLabel} ETA for order ${orderStatus.order_id} is about ${eta.eta_minutes} minute(s) (~${eta.distance_meters} meters, estimated arrival around ${eta.estimated_arrival_at}). Live road routing and traffic data are unavailable.`;
    } else if (eta?.reason === 'LOCATION_STALE') {
      fallbackAnswer = `ETA is currently unavailable for order ${orderStatus.order_id} because the rider's latest location is stale (last updated ~${eta.location_age_seconds ?? 'unknown'} seconds ago). Live road routing and traffic data are unavailable.`;
    } else {
      fallbackAnswer = `ETA is currently unavailable for order ${orderStatus.order_id} (status: ${orderStatus.status}, reason: ${eta?.reason ?? 'DATA_UNAVAILABLE'}).`;
    }
  } else if (intent === 'delay' && delayInfo) {
    fallbackAnswer = `${delayInfo.explanation} (Delay classification: ${delayInfo.delay_reason}, confidence: ${delayInfo.confidence}.)`;
  } else if (intent === 'location') {
    const parts: string[] = [
      `Order ${orderStatus.order_id} from ${orderStatus.restaurant_name} is currently ${orderStatus.status}.`,
    ];
    if (riderLocation?.available) {
      parts.push(
        `Assigned rider (${riderLocation.rider_id}, ${riderLocation.status}) was last seen at (${riderLocation.lat}, ${riderLocation.lng}) at ${riderLocation.last_location_at}.`,
      );
    } else if (riderLocation && !riderLocation.assigned) {
      parts.push('No rider has been assigned yet.');
    } else {
      parts.push('Rider location is currently unavailable.');
    }
    if (eta?.available) {
      parts.push(
        `Approximate straight-line ETA: about ${eta.eta_minutes} minute(s) (~${eta.distance_meters}m; road traffic not included).`,
      );
    }
    fallbackAnswer = parts.join(' ');
  } else {
    const parts: string[] = [
      `Order ${orderStatus.order_id} from ${orderStatus.restaurant_name} is currently ${orderStatus.status} (payment: ${orderStatus.payment_status}).`,
    ];
    if (orderStatus.assigned_rider_id) {
      parts.push(
        `Rider assigned: ${orderStatus.assigned_rider_name ?? orderStatus.assigned_rider_id} (${orderStatus.assigned_rider_status ?? 'UNKNOWN'}).`,
      );
    } else if (orderStatus.status !== 'DELIVERED' && orderStatus.status !== 'CANCELLED') {
      parts.push('No rider has been assigned yet.');
    }
    if (eta?.available) {
      parts.push(
        `Approximate straight-line ETA: ~${eta.eta_minutes} minute(s).`,
      );
    }
    fallbackAnswer = parts.join(' ');
  }

  const facts: Record<string, unknown> = {
    order_status: orderStatus,
    ...(riderLocation ? { rider_location: riderLocation } : {}),
    ...(eta ? { eta } : {}),
    ...(delayInfo ? { delay_information: delayInfo } : {}),
  };

  const aiOut = await generateWithSafeFallback(provider, {
    message: trimmed,
    history,
    facts,
    fallbackAnswer,
    timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
  });

  await appendConversationTurn(user.actor_id, trimmed, aiOut.answer, targetOrderId);

  return {
    answer: aiOut.answer,
    source: 'database',
    provider: aiOut.provider,
    used_fallback: aiOut.used_fallback,
    order_id: targetOrderId,
    delay_reason: delayInfo?.delay_reason ?? null,
    eta,
    tools_used: toolsUsed,
  };
}
