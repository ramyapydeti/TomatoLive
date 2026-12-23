# Stage 1: Build TypeScript sources (API, worker, and migration runner)
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

RUN npm run build \
  && npx tsc scripts/migrate.ts \
    --outDir dist-scripts \
    --module CommonJS \
    --moduleResolution node \
    --target ES2022 \
    --esModuleInterop \
    --skipLibCheck

# Stage 2: Install production-only dependencies
FROM node:20-alpine AS prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Stage 3: Minimal non-root runtime image shared by migrate, api, and worker
FROM node:20-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-scripts ./dist-scripts
COPY migrations ./migrations
COPY package.json ./

USER node

EXPOSE 3000

# Direct node exec form ensures SIGTERM/SIGINT reach the Node process directly.
CMD ["node", "dist/server.js"]
