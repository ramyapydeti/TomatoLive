export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.6.0',
    description:
      'Order Dispatch and Live Tracking Backend. Includes auth, eval actors with Redis GEO seeding, orders, idempotency, state machine, signed payment webhooks, rider GPS locations, Redis Streams dispatch worker, automatic exhausted recovery, Bayesian rider reliability scoring, weighted intelligent dispatch, explainable dispatch decision audit history (admin-only), real-time SSE tracking via Redis Pub/Sub, and tool-based AI customer support.',
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local development server',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
            },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Liveness check',
        tags: ['System'],
        responses: { '200': { description: 'Service is running' } },
      },
    },
    '/ready': {
      get: {
        summary: 'Readiness check (PostgreSQL & Redis)',
        tags: ['System'],
        responses: {
          '200': { description: 'Dependencies ready' },
          '503': { description: 'One or more dependencies unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a CUSTOMER, RESTAURANT, or RIDER (ADMIN forbidden)',
        tags: ['Auth'],
        responses: {
          '201': { description: 'Registered and JWT issued' },
          '403': { description: 'ADMIN registration forbidden' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login and receive a JWT with role and actor_id',
        tags: ['Auth'],
        responses: {
          '200': { description: 'Authenticated' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Generate evaluation riders, restaurants, and customers (requires ENABLE_EVAL_ENDPOINTS=true)',
        description:
          'Creates actors in PostgreSQL and seeds initial rider locations into Redis GEO with active heartbeats so they are immediately ONLINE for dispatch.',
        tags: ['Evaluation'],
        responses: {
          '201': { description: 'Actors and tokens created' },
          '404': { description: 'Evaluation endpoints disabled' },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent via Idempotency-Key header)',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': { description: 'Idempotent replay of original order' },
          '201': { description: 'Order created' },
          '409': { description: 'Idempotency-Key conflict with different body' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Real-time order tracking via Server-Sent Events (SSE)',
        description:
          'Streams real-time tracking updates for an order owned by the authenticated CUSTOMER (or ADMIN). Uses a shared Redis Pub/Sub subscriber per API instance and PostgreSQL for authoritative initial/reconnection snapshots. Authentication tokens MUST be sent via Authorization: Bearer <token> (query string tokens are forbidden). For browser clients that cannot set custom headers on native EventSource, use fetch() streaming or a fetch-event-source client. Supports Last-Event-ID.',
        tags: ['Tracking (SSE)'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          {
            name: 'Last-Event-ID',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'Last SSE event ID received before reconnecting',
          },
        ],
        responses: {
          '200': {
            description:
              'text/event-stream emitting connected, order_status, rider_location, eta_update, order_completed, tracking_error, and periodic heartbeat comments (: heartbeat ...)',
            headers: {
              'Content-Type': { schema: { type: 'string', example: 'text/event-stream; charset=utf-8' } },
              'Cache-Control': { schema: { type: 'string', example: 'no-cache, no-transform' } },
              Connection: { schema: { type: 'string', example: 'keep-alive' } },
              'X-Accel-Buffering': { schema: { type: 'string', example: 'no' } },
            },
            content: {
              'text/event-stream': {
                example: [
                  'id: 1700000000000-1234-1',
                  'event: connected',
                  'data: {"order_id":"...","status":"connected","timestamp":"2026-12-22T17:00:00.000Z"}',
                  '',
                  'id: 1700000000000-1234-2',
                  'event: order_status',
                  'data: {"order_id":"...","status":"PICKED_UP","assigned_rider_id":"...","timestamp":"2026-12-22T17:00:00.000Z"}',
                  '',
                  'id: 1700000005000-1234-3',
                  'event: rider_location',
                  'data: {"order_id":"...","rider_id":"...","lat":16.51,"lng":80.61,"location_updated_at":"2026-12-22T17:00:05.000Z","timestamp":"2026-12-22T17:00:05.000Z"}',
                  '',
                  'id: 1700000005000-1234-4',
                  'event: eta_update',
                  'data: {"order_id":"...","distance_meters":1200,"eta_seconds":173,"eta_minutes":3,"estimated_arrival_at":"2026-12-22T17:02:58.000Z","method":"haversine_straight_line","timestamp":"2026-12-22T17:00:05.000Z"}',
                  '',
                  'id: 1700000180000-1234-5',
                  'event: order_completed',
                  'data: {"order_id":"...","status":"DELIVERED","completed_at":"2026-12-22T17:03:00.000Z","timestamp":"2026-12-22T17:03:00.000Z"}',
                ].join('\n'),
              },
            },
          },
          '400': { description: 'INVALID_ID or TOKEN_IN_QUERY_FORBIDDEN' },
          '401': { description: 'UNAUTHORIZED or INVALID_TOKEN' },
          '403': { description: 'FORBIDDEN (customer can track only their own order)' },
          '404': { description: 'ORDER_NOT_FOUND' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details (authorized owner, restaurant, assigned rider, or admin)',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Order JSON including id, status, total' },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status strictly enforcing state machine and role rules',
        description:
          'Transitioning ACCEPTED -> READY writes a row to dispatch_outbox inside the same transaction. Dispatch never runs synchronously inside this HTTP request.',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Order status updated' },
          '403': { description: 'Forbidden for role/actor' },
          '409': { description: 'Illegal transition, unpaid accept, or missing rider for PICKED_UP' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Update rider GPS coordinates (expected every 5s)',
        description:
          'Validates latitude/longitude, persists latest position in PostgreSQL, updates Redis GEO (riders:geo), and refreshes the 60s heartbeat TTL key. Riders without updates for 60s become OFFLINE. Out-of-order timestamps older than last_location_at are safely ignored.',
        tags: ['Riders & Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -90, maximum: 90, example: 16.5062 },
                  lng: { type: 'number', minimum: -180, maximum: 180, example: 80.648 },
                  recorded_at: {
                    description: 'Optional ISO-8601 timestamp or unix epoch (s or ms)',
                    oneOf: [{ type: 'string', format: 'date-time' }, { type: 'number' }],
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Location processed (includes ignored flag for outdated pings)' },
          '400': { description: 'Invalid coordinates or timestamp' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (token must match rider id or be ADMIN)' },
          '404': { description: 'Rider not found' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active unexpired dispatch offers for a rider',
        description:
          'Returns only PENDING offers whose expires_at > clock_timestamp(). Preserves exact automated evaluation response format.',
        tags: ['Riders & Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': {
            description: 'Active rider offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Accept a dispatch offer safely under PostgreSQL row locks',
        description:
          'Locks rows in strict order (orders -> dispatch_offers -> riders), checks offer expiry against clock_timestamp() AFTER locking, and commits EXPIRED + next dispatch_outbox row even when returning 409. Guarantees zero double assignments and zero capacity violations.',
        tags: ['Riders & Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned atomically' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (offer belongs to another rider)' },
          '404': { description: 'Offer not found' },
          '409': {
            description: 'OFFER_EXPIRED, OFFER_NOT_PENDING, ORDER_ALREADY_ASSIGNED, or RIDER_CAPACITY_FULL',
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Reject a PENDING dispatch offer and queue next eligible rider',
        tags: ['Riders & Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer rejected and next dispatch round enqueued' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
          '404': { description: 'Offer not found' },
          '409': { description: 'OFFER_NOT_PENDING' },
        },
      },
    },
    '/api/admin/orders/{orderId}/dispatch-decisions': {
      get: {
        summary: 'Inspect explainable dispatch decisions for an order (ADMIN only)',
        description:
          'Returns immutable audit records detailing algorithm, version, effective weights snapshot, candidate scores, exclusion reasons, revalidation failures, and truncation metadata. Uses descending dispatch_round cursor pagination.',
        tags: ['Admin Audit'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'orderId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
          {
            name: 'before_round',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 0 },
            description: 'Return decisions with dispatch_round < before_round',
          },
        ],
        responses: {
          '200': { description: 'Paginated dispatch decisions (empty array if none recorded)' },
          '400': { description: 'INVALID_ID or INVALID_QUERY' },
          '401': { description: 'UNAUTHORIZED or INVALID_TOKEN' },
          '403': { description: 'FORBIDDEN (ADMIN role required)' },
          '404': { description: 'ORDER_NOT_FOUND' },
        },
      },
    },
    '/api/admin/intelligence/delays': {
      get: {
        summary: 'Aggregate delivery delay intelligence (ADMIN only)',
        description:
          'Returns PII-free operational aggregates computed in PostgreSQL using the same classification rules as customer support: active orders by delay reason/confidence, stage duration averages, awaiting-assignment stats, dispatch exhaustion/retry counts, and stale rider GPS frequency.',
        tags: ['Admin Audit'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'window_hours',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
          },
        ],
        responses: {
          '200': { description: 'Aggregate delay intelligence summary' },
          '400': { description: 'INVALID_QUERY' },
          '401': { description: 'UNAUTHORIZED or INVALID_TOKEN' },
          '403': { description: 'FORBIDDEN (ADMIN role required)' },
        },
      },
    },
    '/api/support/chat': {
      post: {
        summary: 'AI-powered customer support grounded in verified backend data',
        description:
          'Answers customer questions about their own orders using authorization-enforced backend tools (get_customer_orders, get_order_status, get_rider_location, get_order_eta, get_order_delay_information). Customer identity is taken exclusively from the verified JWT — never from the request body. Supports short per-customer conversation context stored in Redis with TTL. Configured via AI_PROVIDER (fallback | gemini | openai), AI_API_KEY, and AI_MODEL; automatically falls back to deterministic database-grounded answers if an external provider fails or times out. Alias endpoint POST /api/support/ask exposes the exact same contract.',
        tags: ['AI Support'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['message'],
                properties: {
                  message: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 1000,
                    example: 'Where is my order?',
                  },
                },
              },
              examples: {
                whereIsMyOrder: {
                  summary: 'Order location & status',
                  value: { message: 'Where is my order?' },
                },
                whoIsDelivering: {
                  summary: 'Follow-up rider lookup',
                  value: { message: 'Who is delivering it?' },
                },
                eta: {
                  summary: 'Approximate ETA',
                  value: { message: 'When will it arrive?' },
                },
                whyLate: {
                  summary: 'Delay classification',
                  value: { message: 'Why is my order late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded support response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    answer: { type: 'string' },
                    source: { type: 'string', enum: ['database', 'policy'] },
                    provider: { type: 'string', example: 'fallback' },
                    used_fallback: { type: 'boolean' },
                    order_id: { type: 'string', nullable: true },
                    delay_reason: {
                      type: 'string',
                      nullable: true,
                      enum: [
                        'NONE',
                        'RESTAURANT_PREPARATION_DELAY',
                        'RIDER_ASSIGNMENT_DELAY',
                        'RIDER_TRAVEL_DELAY',
                        'TRAFFIC_DELAY',
                        'UNKNOWN_DELAY',
                        null,
                      ],
                    },
                    eta: { type: 'object', nullable: true },
                    tools_used: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'VALIDATION_ERROR (empty or oversized message)' },
          '401': { description: 'UNAUTHORIZED or INVALID_TOKEN' },
          '403': { description: 'FORBIDDEN (CUSTOMER role required)' },
          '429': { description: 'RATE_LIMITED (SUPPORT_RATE_LIMIT_MAX_REQUESTS exceeded)' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Alias for POST /api/support/chat (mandatory PROJECT_BRIEF.md endpoint)',
        description:
          'Exposes the exact same grounded tool-based AI support contract, authorization, rate limits, and fallback behavior as POST /api/support/chat.',
        tags: ['AI Support'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['message'],
                properties: {
                  message: { type: 'string', example: 'Why is my order late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded support response' },
          '400': { description: 'VALIDATION_ERROR' },
          '401': { description: 'UNAUTHORIZED' },
          '403': { description: 'FORBIDDEN' },
          '429': { description: 'RATE_LIMITED' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook (HMAC-SHA256 raw-body verification)',
        tags: ['Payments'],
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=...' },
          },
        ],
        responses: {
          '200': { description: 'Processed or duplicate event acknowledged idempotently' },
          '400': { description: 'Amount mismatch or invalid payload' },
          '401': { description: 'Invalid signature or stale timestamp' },
        },
      },
    },
  },
};
