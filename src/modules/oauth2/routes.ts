import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { parsePermissions, serializePermissions } from '@nebron/permissions';
import { env } from '../../config/env.js';
import {
  getBotOAuthCodesCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import {
  generateBotToken,
  generateOAuthCode,
  sha256Hex,
  timingSafeEqualHex,
} from '../../utils/crypto.js';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../utils/errors.js';
import { serializeBot } from '../bots/service.js';

const authorizeQuerySchema = z.object({
  client_id: z.string().min(1),
  scope: z.string().trim().min(1).default('bot applications.commands'),
  permissions: z.string().trim().default('0'),
  redirect_uri: z.string().url().optional(),
  target_id: z.string().optional(),
  target_type: z.enum(['space', 'user']).optional(),
});

const tokenBodySchema = z.object({
  grant_type: z.enum(['authorization_code', 'client_credentials']).default('authorization_code'),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  code: z.string().optional(),
  redirect_uri: z.string().url().optional(),
});

export interface OAuth2RouteDeps {
  db?: Db;
}

export function createOAuth2Routes(deps: OAuth2RouteDeps = {}): FastifyPluginAsync {
  const resolveDb = () => deps.db ?? getDb();

  return async (app: FastifyInstance) => {
    app.get(
      '/oauth2/authorize',
      {
        schema: {
          description:
            'Build a bot OAuth2 install URL and authorization code with client_id, scope=bot+applications.commands, permissions (BigInt), and redirect_uri',
          tags: ['OAuth2'],
        },
      },
      async (request) => {
        const query = authorizeQuerySchema.parse(request.query ?? {});
        const db = resolveDb();

        if (!ObjectId.isValid(query.client_id)) {
          throw new NotFoundError('Bot application not found', 'bot_not_found');
        }
        const bot = await getBotsCollection(db).findOne({
          _id: new ObjectId(query.client_id),
        });
        if (!bot) {
          throw new NotFoundError('Bot application not found', 'bot_not_found');
        }

        let permissionsBigInt: string;
        try {
          permissionsBigInt = serializePermissions(parsePermissions(query.permissions));
        } catch {
          throw new BadRequestError('Invalid permissions bitfield', 'invalid_permissions');
        }

        const redirectUri =
          query.redirect_uri ?? `${env.WEB_PUBLIC_URL.replace(/\/+$/, '')}/bots/callback`;
        const normalizedScope = query.scope.replace(/\+/g, ' ').trim();
        const encodedScope = normalizedScope
          .split(/\s+/)
          .filter(Boolean)
          .map(encodeURIComponent)
          .join('+');

        const code = generateOAuthCode();
        await getBotOAuthCodesCollection(db).insertOne({
          codeHash: sha256Hex(code),
          botId: bot._id!.toString(),
          clientId: query.client_id,
          redirectUri,
          scope: normalizedScope,
          permissions: permissionsBigInt,
          targetId: query.target_id,
          targetType: query.target_type,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          usedAt: null,
        });

        const authorizeUrl = `${env.BOT_DASHBOARD_URL.replace(/\/+$/, '')}/oauth2/authorize?client_id=${encodeURIComponent(query.client_id)}&scope=${encodedScope}&permissions=${encodeURIComponent(permissionsBigInt)}&redirect_uri=${encodeURIComponent(redirectUri)}`;

        return {
          authorizeUrl,
          client_id: query.client_id,
          scope: normalizedScope,
          permissions: permissionsBigInt,
          redirect_uri: redirectUri,
          code,
          bot: serializeBot(bot),
        };
      }
    );

    app.post(
      '/oauth2/token',
      {
        schema: {
          description: 'Exchange an OAuth2 authorization code or client credentials for a Bearer bot_token',
          tags: ['OAuth2'],
        },
      },
      async (request) => {
        const body = tokenBodySchema.parse(request.body ?? {});
        const db = resolveDb();

        if (!ObjectId.isValid(body.client_id)) {
          throw new UnauthorizedError('Invalid client_id');
        }
        const botsCol = getBotsCollection(db);
        const bot = await botsCol.findOne({ _id: new ObjectId(body.client_id) });
        if (!bot || !bot._id) {
          throw new UnauthorizedError('Invalid client_id');
        }

        let grantedScope = 'bot applications.commands';

        if (body.grant_type === 'client_credentials') {
          if (!body.client_secret) {
            throw new UnauthorizedError('client_secret is required for client_credentials grant');
          }
          const secretHash = sha256Hex(body.client_secret);
          if (!timingSafeEqualHex(secretHash, bot.clientSecretHash)) {
            throw new UnauthorizedError('Invalid client_secret');
          }
        } else {
          if (!body.code) {
            throw new BadRequestError('Authorization code is required', 'missing_code');
          }

          if (body.client_secret) {
            const secretHash = sha256Hex(body.client_secret);
            if (!timingSafeEqualHex(secretHash, bot.clientSecretHash)) {
              throw new UnauthorizedError('Invalid client_secret');
            }
          }

          const codeHash = sha256Hex(body.code);
          const codesCol = getBotOAuthCodesCollection(db);
          const record = await codesCol.findOneAndUpdate(
            {
              codeHash,
              clientId: body.client_id,
              usedAt: null,
              expiresAt: { $gt: new Date() },
            },
            { $set: { usedAt: new Date() } },
            { returnDocument: 'before' }
          );

          if (!record) {
            throw new UnauthorizedError('Invalid or expired OAuth2 authorization code');
          }
          if (body.redirect_uri && record.redirectUri !== body.redirect_uri) {
            throw new BadRequestError('redirect_uri mismatch', 'invalid_redirect_uri');
          }
          grantedScope = record.scope;
        }

        const botToken = generateBotToken();
        await botsCol.updateOne(
          { _id: bot._id },
          {
            $set: {
              tokenHash: sha256Hex(botToken),
              updatedAt: new Date(),
            },
          }
        );

        return {
          token_type: 'Bearer',
          access_token: botToken,
          bot_token: botToken,
          scope: grantedScope,
          bot: serializeBot(bot),
        };
      }
    );
  };
}
