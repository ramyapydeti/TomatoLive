export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.3.0',
    description:
      'Order Dispatch and Live Tracking Backend. Phase 4 active (auth, eval actors with Redis GEO seeding, orders, idempotency, state machine, signed payment webhooks, rider GPS locations, Redis Streams asynchronous dispatch worker, offers, expiry, and safe concurrent acceptance). Phases 5-6 pending.',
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
