import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { PermissionBits, serializePermissions } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import { jwksService } from '../src/plugins/jwt.js';
import { BotsService } from '../src/modules/bots/service.js';
import { createMockDb } from './helpers/mock-db.js';

describe('bot registration & oauth2 flow', () => {
  let app: FastifyInstance | null = null;
  let privateKey: CryptoKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'RS256';
    jwksService.setLocalJwks({ keys: [publicJwk] });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  async function signUserToken(userId: string): Promise<string> {
    return new SignJWT({ sub: userId, role: 'user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('creates bot marked isBot: true, builds OAuth2 authorize URL, and exchanges code for bot_token', async () => {
    const db = createMockDb();
    const botsService = new BotsService(db);
    app = await buildApp({ db, botsService });

    const userJwt = await signUserToken('user_owner_1');
    const createRes = await app.inject({
      method: 'POST',
      url: '/bots',
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: {
        name: 'HelperBot',
        description: 'Moderation and utility bot',
        flags: 3,
      },
    });

    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.bot.name).toBe('HelperBot');
    expect(created.bot.isBot).toBe(true);
    expect(created.token).toMatch(/^nb_bot_/);
    expect(created.clientSecret).toMatch(/^nb_sec_/);

    const botId = created.bot.id;
    const desiredPerms = serializePermissions(
      PermissionBits.SEND_MESSAGES | PermissionBits.MANAGE_MESSAGES
    );

    const authRes = await app.inject({
      method: 'GET',
      url: `/oauth2/authorize?client_id=${botId}&scope=bot+applications.commands&permissions=${desiredPerms}&redirect_uri=${encodeURIComponent('http://localhost:3000/bots/callback')}`,
    });

    expect(authRes.statusCode).toBe(200);
    const authJson = authRes.json();
    expect(authJson.client_id).toBe(botId);
    expect(authJson.scope).toBe('bot applications.commands');
    expect(authJson.permissions).toBe(desiredPerms);
    expect(authJson.redirect_uri).toBe('http://localhost:3000/bots/callback');
    expect(authJson.authorizeUrl).toContain(`client_id=${botId}`);
    expect(authJson.authorizeUrl).toContain('scope=bot+applications.commands');
    expect(authJson.authorizeUrl).toContain(`permissions=${desiredPerms}`);
    expect(authJson.code).toBeTruthy();

    const tokenRes = await app.inject({
      method: 'POST',
      url: '/oauth2/token',
      payload: {
        grant_type: 'authorization_code',
        client_id: botId,
        client_secret: created.clientSecret,
        code: authJson.code,
        redirect_uri: 'http://localhost:3000/bots/callback',
      },
    });

    expect(tokenRes.statusCode).toBe(200);
    const tokenJson = tokenRes.json();
    expect(tokenJson.token_type).toBe('Bearer');
    expect(tokenJson.access_token).toMatch(/^nb_bot_/);
    expect(tokenJson.bot_token).toBe(tokenJson.access_token);
    expect(tokenJson.bot.isBot).toBe(true);

    // Reusing the one-time authorization code fails
    const replayRes = await app.inject({
      method: 'POST',
      url: '/oauth2/token',
      payload: {
        grant_type: 'authorization_code',
        client_id: botId,
        client_secret: created.clientSecret,
        code: authJson.code,
      },
    });
    expect(replayRes.statusCode).toBe(401);
  });

  it('registers slash commands and exposes public bot profile with isBot: true', async () => {
    const db = createMockDb();
    const botsService = new BotsService(db);
    app = await buildApp({ db, botsService });

    const userJwt = await signUserToken('user_owner_2');
    const createRes = await app.inject({
      method: 'POST',
      url: '/bots',
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: { name: 'CmdBot', flags: 1 },
    });
    const botId = createRes.json().bot.id;

    const putCmdRes = await app.inject({
      method: 'PUT',
      url: `/bots/${botId}/commands`,
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: {
        name: 'ping',
        description: 'Respond with pong',
        options: [],
      },
    });
    expect(putCmdRes.statusCode).toBe(200);
    expect(putCmdRes.json().command.name).toBe('ping');

    const listCmdRes = await app.inject({
      method: 'GET',
      url: `/bots/${botId}/commands`,
    });
    expect(listCmdRes.statusCode).toBe(200);
    expect(listCmdRes.json().commands).toHaveLength(1);
    expect(listCmdRes.json().commands[0].name).toBe('ping');

    const profileRes = await app.inject({
      method: 'GET',
      url: `/bots/${botId}`,
    });
    expect(profileRes.statusCode).toBe(200);
    expect(profileRes.json().bot.isBot).toBe(true);
    expect(profileRes.json().bot.name).toBe('CmdBot');
  });
});
