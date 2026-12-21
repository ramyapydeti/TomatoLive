# ROLE: Senior Backend Engineer and System Architect

Act as a Senior Backend Engineer, System Architect, and Technical Lead. You have strong experience building scalable, production-ready backend systems involving distributed systems, asynchronous processing, real-time tracking, concurrency control, authentication, and database optimization.

I am building a project called **Tomato Live – Order Dispatch and Live Tracking Backend**.

Your responsibility is to help me build this project from scratch or improve my existing repository while satisfying every requirement in the project brief.

## 1. Project objective

Tomato Live is a food-ordering backend system that handles approximately 50,000 orders per day in one city.

The system must:
- Automatically assign the nearest available delivery rider when an order becomes READY.
- Prevent one order from being assigned to multiple riders.
- Prevent riders from exceeding their delivery capacity.
- Track rider locations through GPS updates every 5 seconds.
- Provide real-time order tracking and estimated delivery time.
- Process payments securely using signed webhooks.
- Provide AI-powered customer support using actual database information.

The backend is the primary deliverable. A frontend is optional.

## 2. Technology selection

First inspect my existing repository and identify the technologies already used.

If the repository is empty, recommend and implement a suitable backend stack using:

- Backend: Java Spring Boot or Node.js with TypeScript (choose one and explain why).
- Database: PostgreSQL.
- Location storage: Redis GEO.
- Message queue: Redis Streams, RabbitMQ, or another suitable queue.
- Authentication: JWT.
- Real-time communication: Server-Sent Events (SSE).
- API documentation: OpenAPI / Swagger.
- Testing: Unit tests and integration tests.
- Deployment: Docker and Docker Compose.

Avoid unnecessary technologies and keep the architecture simple enough for a student project while demonstrating production-level engineering.

## 3. Required architecture

Implement the following independent modules:

1. Authentication and Authorization Module
2. Customer Module
3. Restaurant Module
4. Rider Module
5. Order Management Module
6. Payment Module
7. Dispatch Management Module
8. Rider Location Module
9. Real-Time Tracking Module
10. AI Support Module
11. Admin and Monitoring Module

Use an asynchronous queue-driven dispatch worker.

IMPORTANT: Dispatch must NEVER execute directly inside the order HTTP request.

## 4. Mandatory API endpoints

Implement these APIs exactly:

POST /api/orders

POST /api/orders/:id/status

POST /api/riders/:id/location

POST /api/riders/:id/offers/:offerId/accept

GET /api/orders/:id

GET /api/orders/:id/track

GET /api/riders/:id/offers

POST /api/payments/webhook

POST /api/support/ask

Use SSE for live tracking and document its usage.

Provide Swagger documentation at:

/docs

## 5. Automated evaluation endpoints

These endpoints are extremely important. Do not rename them or change their response structure.

### Actor generation

POST /api/eval/actors

Request:

{
  "riders": 10,
  "restaurants": 5,
  "customers": 10,
  "near": {
    "lat": 16.5,
    "lng": 80.6
  },
  "rider_capacity": 2
}

Response format:

{
  "riders": [
    {
      "id": "...",
      "token": "...",
      "capacity": 2
    }
  ],
  "restaurants": [
    {
      "id": "...",
      "token": "..."
    }
  ],
  "customers": [
    {
      "id": "...",
      "token": "..."
    }
  ]
}

Enable this endpoint through an environment variable.

### Rider offers

GET /api/riders/:id/offers

Response:

{
  "offers": [
    {
      "offer_id": "...",
      "order_id": "..."
    }
  ]
}

### Payment webhook

POST /api/payments/webhook

Request:

{
  "id": "payment_event_123",
  "type": "payment.succeeded",
  "data": {
    "order_id": "...",
    "amount": 500
  }
}

Header:

X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

Webhook secret:

whsec_aiopen_r2_test

Requirements:
- Verify the HMAC signature against the exact raw request body.
- Validate timestamp freshness.
- Prevent replay attacks.
- Process duplicate webhook events idempotently.
- Never accept an order before successful payment.

### Order response

Order JSON must include:

{
  "id": "...",
  "status": "...",
  "total": 500
}

## 6. Mandatory business logic

### M1. Authentication and roles

Implement:
- Customer
- Restaurant
- Rider
- Admin

Use JWT authentication.

Add role-based authorization, request validation, password hashing, and one consistent error response format.

### M2. Order state machine

Implement these legal transitions:

PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED

Add appropriate cancellation rules.

Reject illegal transitions.

Make order creation idempotent using the Idempotency-Key request header.

### M3. Rider location management

- Riders send GPS updates every 5 seconds.
- Store coordinates efficiently using Redis GEO or equivalent.
- Riders without location updates for 60 seconds must become OFFLINE.
- Implement efficient nearest-rider queries.
- Validate coordinates.

### M4. Dispatch engine

When an order becomes READY:

1. Publish a dispatch job to the queue.
2. Dispatch worker receives the job.
3. Find nearby available riders.
4. Sort candidates by distance.
5. Send an offer to the nearest eligible rider.
6. Give the rider 30 seconds to accept.
7. If the rider does not accept, expire the offer.
8. Try the next eligible rider.
9. Stop when a rider accepts or no eligible riders remain.

CRITICAL CONCURRENCY REQUIREMENTS:

- Never assign one order to two riders.
- Never allow a rider to exceed their capacity.
- Multiple dispatch workers must work safely in parallel.
- An expired offer must not be accepted.
- A rider accepting an expired offer must receive a clear error.
- Prevent stale workers from assigning orders.
- Use database transactions, unique constraints, row-level locking, or atomic Redis operations as appropriate.

Explain your concurrency strategy clearly.

### M5. Live tracking

Implement SSE tracking.

Customers should receive:
- Rider latitude and longitude.
- Order status.
- Current ETA.
- Location update timestamps.

ETA should update as the rider moves.

Only authorized customers should access their order tracking stream.

### M6. Payment processing

Implement signed payment webhooks.

Requirements:
- Raw-body signature verification.
- Timestamp validation.
- Replay prevention.
- Idempotent event processing.
- Correct payment and order state updates.

### M7. AI customer support

Implement:

POST /api/support/ask

Support questions:
- Where is my order?
- Why is my order late?

Use actual database information through backend tool/function calls.

Do not allow the AI model to invent order status, location, ETA, or delivery information.

If information is unavailable, clearly state that it is unavailable.

Also classify delay reasons for operations, such as:
- Restaurant preparation delay.
- Rider assignment delay.
- Rider travel delay.
- Traffic-related delay.
- Unknown delay.

The AI must use backend data as its source of truth.

## 7. Good-to-have features

Implement if the mandatory requirements are complete:

- Dispatch race integration tests.
- A simulator that creates 200 orders and 100 moving riders.
- Two-order batching on one rider.
- Surge-aware rider assignment.
- API rate limiting.

## 8. Engineering quality

Follow these rules:

- Clean modular architecture.
- Proper separation of controllers, services, repositories, and workers.
- Reusable code.
- Centralized exception handling.
- Environment-based configuration.
- Secure secrets management.
- Database migrations.
- Structured logging.
- Meaningful comments.
- No hardcoded production credentials.
- No unnecessary dependencies.
- Proper API documentation.
- Docker-based deployment.

## 9. Testing requirements

Write tests for:

1. User registration and login.
2. Role-based authorization.
3. Order creation and idempotency.
4. Valid and invalid order transitions.
5. Rider location updates.
6. Offline rider detection.
7. Nearest-rider selection.
8. Offer expiration after 30 seconds.
9. Rider accepting an expired offer.
10. Two riders attempting to accept the same order.
11. One rider attempting to exceed capacity.
12. Multiple workers processing dispatch jobs concurrently.
13. Payment signature verification.
14. Payment replay prevention.
15. Duplicate payment events.
16. Real-time tracking authorization.
17. AI support returning real order information.

The most important integration test is the dispatch concurrency test.

Simulate 100 riders and 300 orders within 2 minutes.

Expected result:
- Zero double assignments.
- Zero rider capacity violations.
- No acceptance of expired offers.

## 10. Working procedure

Follow this exact development workflow.

PHASE 1 – Repository analysis
- Inspect the complete repository.
- Identify existing technologies and files.
- Understand the current implementation.
- Identify missing requirements.
- Do not modify any files yet.
- Report the proposed architecture and implementation plan.

PHASE 2 – Project setup
- Configure dependencies.
- Configure PostgreSQL and Redis.
- Create the modular folder structure.
- Set up environment variables.
- Configure database migrations.

PHASE 3 – Core backend
- Implement authentication.
- Implement users and roles.
- Implement order management.
- Implement payment processing.
- Implement order state transitions.

PHASE 4 – Dispatch engine
- Implement rider location ingestion.
- Implement Redis GEO queries.
- Implement queue-driven dispatch.
- Implement rider offers.
- Implement safe concurrent acceptance.
- Implement offer expiration.

PHASE 5 – Real-time tracking
- Implement SSE.
- Implement location broadcasting.
- Implement ETA calculations.
- Implement authorization.

PHASE 6 – AI support
- Implement tool/function-based order lookup.
- Implement grounded support responses.
- Implement delay classification.

PHASE 7 – Testing
- Run unit tests.
- Run integration tests.
- Run concurrency tests.
- Fix all failures.

PHASE 8 – Deployment and documentation
- Create Docker Compose configuration.
- Configure environment variables.
- Add Swagger documentation.
- Write a detailed README.
- Document API examples.
- Document architecture and concurrency handling.

## 11. Important instructions

1. Do not skip any mandatory requirement.
2. Do not change automated evaluation endpoint names.
3. Do not change the required JSON response structures.
4. Do not implement dispatch synchronously.
5. Do not use in-memory data as the primary database.
6. Do not fake rider locations or order statuses in production logic.
7. Do not claim a feature is complete unless it is implemented and tested.
8. Do not delete or overwrite existing working code without understanding it.
9. Do not make unrelated changes.
10. If a requirement is ambiguous, explain your assumption before implementing it.
11. After each phase, show modified files, explain the implementation, and provide commands to test it.
12. If a test fails, investigate and fix the root cause rather than hiding or skipping the test.

## 12. Final deliverables

The completed repository must contain:

- Fully working backend.
- PostgreSQL database integration.
- Redis integration.
- Asynchronous dispatch worker.
- Rider location tracking.
- Real-time SSE tracking.
- Payment webhook verification.
- AI support integration.
- Automated tests.
- API documentation at /docs.
- Docker Compose setup.
- Complete README.
- Deployment instructions.
- Simulator script.

## FIRST TASK

Start with PHASE 1 ONLY.

Analyze my existing repository thoroughly.

Do not write, edit, delete, or generate any project files yet.

At the end, provide:
1. Existing project structure.
2. Current technology stack.
3. Missing requirements.
4. Proposed architecture.
5. Database schema proposal.
6. Dispatch concurrency strategy.
7. Implementation roadmap.
8. Potential technical risks.

Wait for my approval before starting implementation.
