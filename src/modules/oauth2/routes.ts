import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { parsePermissions, serializePermissions } from '@nebron/permissions';
import { env } from '../../config/env.js';
import {
  getBotInstallsCollection,
  getBotOAuthCodesCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import { getRedisClient } from '../../plugins/redis.js';
import {
  generateBotToken,
  generateOAuthCode,
  sha256Hex,
  timingSafeEqualHex,
} from '../../utils/crypto.js';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../utils/errors.js';
import { serializeBot } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';

const authorizeQuerySchema = z.object({
  client_id: z.string().min(1),
  scope: z.string().trim().min(1).default('bot applications.commands'),
  permissions: z.string().trim().default('0'),
  redirect_uri: z.string().url().optional(),
  target_id: z.string().optional(),
  target_type: z.enum(['space', 'user']).optional(),
  user_id: z.string().optional(),
  user_app_scopes: z.string().optional(),
});

const tokenBodySchema = z.object({
  grant_type: z.enum(['authorization_code', 'client_credentials']).default('authorization_code'),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  code: z.string().optional(),
  redirect_uri: z.string().url().optional(),
  user_id: z.string().optional(),
  user_app_scopes: z.array(z.string().min(1)).optional(),
});

export interface OAuth2RouteDeps {
  db?: Db;
  bridge?: PlatformBridge;
}

export function createOAuth2Routes(deps: OAuth2RouteDeps = {}): FastifyPluginAsync {
  const resolveDb = () => deps.db ?? getDb();
  const bridge = deps.bridge ?? defaultPlatformBridge;

  return async (app: FastifyInstance) => {
    app.get(
      '/oauth2/authorize',
      {
        schema: {
          description:
            'Build a bot or User App OAuth2 install URL and authorization code (supports scope=bot+applications.commands and scope=user_app)',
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
        const scopeTokens = normalizedScope.split(/\s+/).filter(Boolean);
        const isUserApp = scopeTokens.includes('user_app');
        const resolvedTargetType = isUserApp ? 'user' : (query.target_type ?? 'space');
        const resolvedTargetId = isUserApp
          ? (query.user_id ?? query.target_id)
          : query.target_id;
        const requestedUserAppScopes = query.user_app_scopes
          ? query.user_app_scopes
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : Array.isArray(bot.user_app_scopes)
            ? bot.user_app_scopes
            : [];

        const encodedScope = scopeTokens.map(encodeURIComponent).join('+');

        const code = generateOAuthCode();
        await getBotOAuthCodesCollection(db).insertOne({
          codeHash: sha256Hex(code),
          botId: bot._id!.toString(),
          clientId: query.client_id,
          redirectUri,
          scope: normalizedScope,
          permissions: permissionsBigInt,
          targetId: resolvedTargetId,
          targetType: resolvedTargetType,
          userId: resolvedTargetType === 'user' ? resolvedTargetId : undefined,
          user_app_scopes: requestedUserAppScopes,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          usedAt: null,
        });

        const authorizeUrl = `${env.BOT_DASHBOARD_URL.replace(/\/+$/, '')}/oauth2/authorize?client_id=${encodeURIComponent(query.client_id)}&scope=${encodedScope}&permissions=${encodeURIComponent(permissionsBigInt)}&redirect_uri=${encodeURIComponent(redirectUri)}`;

        return {
          authorizeUrl,
          client_id: query.client_id,
          scope: normalizedScope,
          permissions: permissionsBigInt,
          target_type: resolvedTargetType,
          user_app_scopes: requestedUserAppScopes,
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
          description:
            'Exchange an OAuth2 authorization code or client credentials for a Bearer bot_token and (for user_app) delegated access_token',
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
        let resolvedUserId = body.user_id;
        let resolvedPermissions = '0';
        let resolvedUserAppScopes: string[] =
          body.user_app_scopes ?? (Array.isArray(bot.user_app_scopes) ? bot.user_app_scopes : []);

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
          resolvedPermissions = record.permissions ?? '0';
          resolvedUserId = resolvedUserId ?? record.userId ?? (record.targetType === 'user' ? record.targetId : undefined);
          if (Array.isArray(record.user_app_scopes) && record.user_app_scopes.length > 0) {
            resolvedUserAppScopes = record.user_app_scopes;
          }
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

        const scopeTokens = grantedScope.split(/\s+/).filter(Boolean);
        const isUserApp = scopeTokens.includes('user_app');
        let accessToken = botToken;

        if (isUserApp) {
          if (!resolvedUserId) {
            throw new BadRequestError(
              'user_id is required when exchanging a user_app authorization code',
              'missing_user_id'
            );
          }

          const botIdStr = bot._id.toString();
          const finalScopes =
            resolvedUserAppScopes.length > 0
              ? resolvedUserAppScopes
              : ['feed.write', 'chat.read', 'notifications.read'];

          await getBotInstallsCollection(db).findOneAndUpdate(
            { botId: botIdStr, targetId: resolvedUserId },
            {
              $set: {
                targetType: 'user',
                permissions: resolvedPermissions,
                user_app_scopes: finalScopes,
                installedBy: resolvedUserId,
              },
              $setOnInsert: {
                botId: botIdStr,
                targetId: resolvedUserId,
                createdAt: new Date(),
              },
            },
            { upsert: true, returnDocument: 'after' }
          );

          try {
            await getRedisClient().del(`revoked:userapp:${resolvedUserId}:${botIdStr}`);
          } catch {
            // Redis optional in unit tests
          }

          accessToken = await bridge.mintUserAppAccessToken({
            userId: resolvedUserId,
            botId: botIdStr,
            scopes: finalScopes,
          });

          return {
            token_type: 'Bearer',
            access_token: accessToken,
            bot_token: botToken,
            scope: grantedScope,
            user_id: resolvedUserId,
            scopes: finalScopes,
            bot: serializeBot(bot),
          };
        }

        return {
          token_type: 'Bearer',
          access_token: accessToken,
          bot_token: botToken,
          scope: grantedScope,
          bot: serializeBot(bot),
        };
      }
    );
  };
}
