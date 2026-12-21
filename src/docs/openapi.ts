export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.2.0',
    description:
      'Order Dispatch and Live Tracking Backend. Phase 3 active (auth, eval actors, orders, idempotency, state machine, signed payment webhooks). Phases 4-6 pending.',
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
        tags: ['Evaluation'],
        responses: {
          '201': { description: 'Actors and tokens created (Redis GEO seeding deferred to Phase 4)' },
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
