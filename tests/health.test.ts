import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

describe('bot-gateway health routes', () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('returns 200 ok when mongo, redis, and jwks checks pass', async () => {
    app = await buildApp({
      healthDeps: {
        checkMongo: async () => true,
        checkRedis: async () => true,
        checkJwks: () => true,
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      mongo: 'ok',
      redis: 'ok',
      jwks: 'ok',
      version: '1.0.0',
    });
  });

  it('returns 200 degraded when jwks is not ready yet', async () => {
    app = await buildApp({
      healthDeps: {
        checkMongo: async () => true,
        checkRedis: async () => true,
        checkJwks: () => false,
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('degraded');
    expect(res.json().jwks).toBe('stale');
  });

  it('returns 503 degraded when mongo check fails', async () => {
    app = await buildApp({
      healthDeps: {
        checkMongo: async () => false,
        checkRedis: async () => true,
        checkJwks: () => true,
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('degraded');
    expect(res.json().mongo).toBe('down');
  });
});
