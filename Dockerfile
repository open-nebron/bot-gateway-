# Multi-stage Dockerfile for Nebron bot-gateway microservice

FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json tsconfig.json ./
COPY vendor/ ./vendor/

RUN npm install

COPY src/ ./src/
RUN npm run build

FROM node:20-slim AS runner

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends wget ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1001 appgroup \
  && useradd -u 1001 -g appgroup -m -s /bin/sh appuser

ENV NODE_ENV=production
ENV PORT=4009

COPY package*.json ./
COPY vendor/ ./vendor/
RUN npm install --omit=dev && npm cache clean --force

COPY --from=builder --chown=1001:1001 /app/dist ./dist

USER 1001

EXPOSE 4009

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4009/health || exit 1

CMD ["node", "dist/index.js"]
