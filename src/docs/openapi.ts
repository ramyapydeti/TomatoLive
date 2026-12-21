export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.1.0',
    description:
      'Order Dispatch and Live Tracking Backend. Phase 2 skeleton (health & readiness endpoints active; business modules implemented in Phases 3-6).',
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local development server',
    },
  ],
  paths: {
    '/health': {
      get: {
        summary: 'Liveness check',
        tags: ['System'],
        responses: {
          '200': {
            description: 'Service is running',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ok' },
                    service: { type: 'string', example: 'tomato-live' },
                    timestamp: { type: 'string', format: 'date-time' },
                    uptime_seconds: { type: 'number' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/ready': {
      get: {
        summary: 'Readiness check (PostgreSQL & Redis)',
        tags: ['System'],
        responses: {
          '200': {
            description: 'Dependencies ready',
          },
          '503': {
            description: 'One or more dependencies unavailable',
          },
        },
      },
    },
  },
};
