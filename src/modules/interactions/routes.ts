import crypto from 'node:crypto';
import { PermissionBits } from '@nebron/permissions';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import {
  getBotCommandsCollection,
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import { timingSafeEqualHex, sha256Hex } from '../../utils/crypto.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import {
  defaultPlatformBridge,
  type PlatformBridge,
} from '../bridges/platform-bridge.js';
import type { BotEventDispatcher } from '../gateway/dispatcher.js';

export interface StoredInteraction {
  interactionId: string;
  tokenHash: string;
  botId: string;
  botName: string;
  botAvatarUrl: string | null;
  userId: string;
  conversationId: string;
  spaceId: string | null;
  type:
    | 'clickable'
    | 'dropdown'
    | 'trigger'
    | 'form_submit'
    | 'context_message'
    | 'context_user'
    | 'message_context'
    | 'user_context'
    | 'button'
    | 'select'
    | 'command'
    | 'command_execute'
    | 'COMMAND_EXECUTE'
    | 'modal_submit';
  expiresAt: number;
}

export interface AutocompleteChoice {
  name: string;
  value: string | number;
}

interface PendingAutocomplete {
  tokenHash: string;
  botId: string;
  expiresAt: number;
  resolve: (choices: AutocompleteChoice[]) => void;
  timer: NodeJS.Timeout;
}

const createInteractionBodySchema = z.object({
  type: z.union([
    z.enum([
      'clickable',
      'dropdown',
      'trigger',
      'form_submit',
      'context_message',
      'context_user',
      'message_context',
      'user_context',
      'button',
      'select',
      'command',
      'command_execute',
      'COMMAND_EXECUTE',
      'modal_submit',
    ]),
    z.literal(2),
    z.literal(3),
    z.literal(5),
  ]).optional().default('COMMAND_EXECUTE'),
  botId: z.string().min(1).optional(),
  conversationId: z.string().min(1),
  spaceId: z.string().nullable().optional(),
  messageId: z.string().optional(),
  targetMessageId: z.string().optional(),
  targetUserId: z.string().optional(),
  id: z.string().max(128).optional(),
  customId: z.string().max(128).optional(),
  values: z.array(z.string().max(200)).max(25).optional(),
  commandId: z.string().max(64).optional(),
  triggerName: z.string().max(64).optional(),
  commandName: z.string().max(64).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  parentInteractionId: z.string().optional(),
});

const autocompleteRequestBodySchema = z.object({
  botId: z.string().min(1),
  conversationId: z.string().min(1),
  commandId: z.string().max(64).optional(),
  commandName: z.string().min(1).max(64),
  focusedOption: z.string().min(1).max(32),
  focusedValue: z.string().max(200).optional().default(''),
  options: z.record(z.string(), z.unknown()).optional(),
});

const autocompleteCallbackBodySchema = z.object({
  choices: z
    .array(
      z.object({
        name: z.string().min(1).max(100),
        value: z.union([z.string().max(100), z.number()]),
      })
    )
    .max(25),
});

const interactionCallbackDataSchema = z.object({
  content: z.string().max(4000).optional(),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  ephemeral: z.boolean().optional(),
  title: z.string().max(100).optional(),
  id: z.string().max(128).optional(),
  customId: z.string().max(128).optional(),
  fields: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
});

const interactionCallbackBodySchema = interactionCallbackDataSchema.extend({
  type: z.union([z.enum(['message', 'form', 'modal']), z.literal(4), z.literal(9)]).default('message'),
  data: interactionCallbackDataSchema.optional(),
});

function normalizeInteractionType(
  raw:
    | 'clickable'
    | 'dropdown'
    | 'trigger'
    | 'form_submit'
    | 'context_message'
    | 'context_user'
    | 'message_context'
    | 'user_context'
    | 'button'
    | 'select'
    | 'command'
    | 'command_execute'
    | 'COMMAND_EXECUTE'
    | 'modal_submit'
    | 2
    | 3
    | 5
): StoredInteraction['type'] {
  if (raw === 2) return 'trigger';
  if (raw === 3) return 'clickable';
  if (raw === 5) return 'form_submit';
  return raw;
}

export interface InteractionRouteDeps {
  db?: Db;
  botsService?: BotsService;
  bridge?: PlatformBridge;
  eventDispatcher: BotEventDispatcher;
}

export function createInteractionsRoutes(deps: InteractionRouteDeps): FastifyPluginAsync {
  const botsService =
    deps.botsService ?? (deps.db ? new BotsService(deps.db) : defaultBotsService);
  const bridge = deps.bridge ?? defaultPlatformBridge;
  const resolveDb = () => deps.db ?? getDb();
  const pendingInteractions = new Map<string, StoredInteraction>();
  const pendingAutocompletes = new Map<string, PendingAutocomplete>();

  const coerceCommandOptions = (
    rawOptions: Record<string, unknown>,
    schemaOptions: Array<{ name: string; type: string }>
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...rawOptions };
    const byName = new Map(schemaOptions.map((o) => [o.name, o.type.toUpperCase()]));
    for (const [k, v] of Object.entries(rawOptions)) {
      const optType = byName.get(k);
      if (!optType || v === undefined || v === null) continue;
      if (optType === 'INTEGER') {
        const n = typeof v === 'number' ? Math.trunc(v) : Number.parseInt(String(v), 10);
        if (!Number.isNaN(n)) out[k] = n;
      } else if (optType === 'NUMBER') {
        const n = typeof v === 'number' ? v : Number(String(v));
        if (!Number.isNaN(n)) out[k] = n;
      } else if (optType === 'BOOLEAN') {
        if (typeof v === 'boolean') out[k] = v;
        else out[k] = String(v).toLowerCase() === 'true' || String(v) === '1';
      } else if (optType === 'USER' || optType === 'CHANNEL' || optType === 'ROLE') {
        const s = String(v).trim();
        out[k] = s.replace(/^[@#]/, '');
      }
    }
    return out;
  };

  function pruneExpired(): void {
    const now = Date.now();
    for (const [id, item] of pendingInteractions.entries()) {
      if (item.expiresAt <= now) {
        pendingInteractions.delete(id);
      }
    }
  }

  async function processInteractionReply(params: {
    ctx: StoredInteraction;
    body: z.infer<typeof interactionCallbackBodySchema>;
  }): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
    const { ctx, body } = params;
    const isForm = body.type === 'form' || body.type === 'modal' || body.type === 9;
    const inner = body.data ?? {};

    if (isForm) {
      const title = inner.title ?? body.title ?? 'Bot Input';
      const formId =
        inner.id ?? inner.customId ?? body.id ?? body.customId ?? `form_${ctx.interactionId}`;
      const fields = inner.fields ?? body.fields ?? [];
      if (fields.length === 0) {
        throw new BadRequestError('Form must include at least one input field', 'empty_modal');
      }
      const formPayload = { id: formId, title, fields };
      await bridge.openBotModal({
        targetUserId: ctx.userId,
        interactionId: ctx.interactionId,
        botId: ctx.botId,
        botName: ctx.botName,
        conversationId: ctx.conversationId,
        id: formId,
        customId: formId,
        title,
        fields,
        form: formPayload,
      });
      return {
        statusCode: 202,
        payload: {
          ok: true,
          deliveredTo: 'form',
          form: formPayload,
          interactionId: ctx.interactionId,
        },
      };
    }

    const content = inner.content ?? body.content ?? '';
    const cards = inner.cards ?? body.cards ?? inner.embeds ?? body.embeds;
    const panels = inner.panels ?? body.panels ?? inner.components ?? body.components;
    const ephemeral = Boolean(inner.ephemeral ?? body.ephemeral);

    const message = await bridge.sendBotMessage(ctx.conversationId, {
      senderId: ctx.botId,
      content,
      cards,
      panels,
      botName: ctx.botName,
      botAvatarUrl: ctx.botAvatarUrl,
      interactionId: ctx.interactionId,
      ephemeral,
      targetUserId: ephemeral ? ctx.userId : undefined,
    });

    return {
      statusCode: 201,
      payload: {
        data: message,
        ephemeral,
        interactionId: ctx.interactionId,
      },
    };
  }

  return async (app: FastifyInstance) => {
    const handleCreateInteraction = async (request: any, reply: any) => {
      pruneExpired();
      const body = createInteractionBodySchema.parse(request.body ?? {});
      const userId = request.user!.userId;
      const db = resolveDb();

      let cmdDoc: any = null;
      if (body.commandId && ObjectId.isValid(body.commandId)) {
        cmdDoc = await getBotCommandsCollection(db).findOne({ _id: new ObjectId(body.commandId) });
      }
      const resolvedBotId = body.botId || cmdDoc?.botId || '';
      if (!resolvedBotId || !ObjectId.isValid(resolvedBotId)) {
        throw new NotFoundError('Bot not found', 'bot_not_found');
      }
      const botDoc = await getBotsCollection(db).findOne({ _id: new ObjectId(resolvedBotId) });
      if (!botDoc) {
        throw new NotFoundError('Bot not found', 'bot_not_found');
      }

      const conv = await bridge.getConversationMeta(body.conversationId);
      if (!conv) {
        throw new NotFoundError('Channel not found', 'channel_not_found');
      }

      if (conv.encryptionLocked) {
        throw new ForbiddenError(
          'Bots cannot process interactions inside E2E encrypted channels',
          'channel_encrypted'
        );
      }

      const installs = getBotInstallsCollection(db);
      let install = null;
      if (conv.spaceId && (conv.kind === 'channel' || conv.kind === 'thread')) {
        install = await installs.findOne({
          botId: resolvedBotId,
          targetId: conv.spaceId,
          targetType: 'space',
        });
      } else {
        const candidates = Array.from(new Set([...(conv.memberIds ?? []), body.conversationId, userId]));
        install = await installs.findOne({
          botId: resolvedBotId,
          targetId: { $in: candidates },
          targetType: 'user',
        });
      }

      if (!install) {
        throw new ForbiddenError('Bot is not installed in this channel or DM', 'bot_not_installed');
      }

      const interactionId = `int_${crypto.randomBytes(12).toString('hex')}`;
      const token = `nb_int_${crypto.randomBytes(24).toString('hex')}`;
      const normalizedType = normalizeInteractionType(body.type);

      const stored: StoredInteraction = {
        interactionId,
        tokenHash: sha256Hex(token),
        botId: resolvedBotId,
        botName: botDoc.name,
        botAvatarUrl: botDoc.avatarUrl ?? null,
        userId,
        conversationId: body.conversationId,
        spaceId: body.spaceId ?? conv.spaceId ?? null,
        type: normalizedType,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      pendingInteractions.set(interactionId, stored);

      const targetId = body.id ?? body.customId ?? null;
      const triggerName = body.triggerName ?? body.commandName ?? cmdDoc?.name ?? null;
      const targetMessageId = body.targetMessageId ?? body.messageId ?? null;
      const targetUserId = body.targetUserId ?? null;

      if (!cmdDoc && triggerName) {
        cmdDoc = await getBotCommandsCollection(db).findOne({
          botId: resolvedBotId,
          name: triggerName.trim().toLowerCase(),
        });
      }

      // Enforce defaultMemberPermissions when executing a registered command in a Space
      if (cmdDoc && conv.spaceId) {
        let requiredPerm = 0n;
        try {
          requiredPerm = BigInt(cmdDoc.defaultMemberPermissions ?? '0');
        } catch {
          requiredPerm = 0n;
        }
        if (requiredPerm !== 0n && bridge.getSpaceMemberPermissions) {
          const memberPerms = await bridge.getSpaceMemberPermissions(conv.spaceId, userId);
          const isAdmin =
            memberPerms.isOwner ||
            (memberPerms.permissions & PermissionBits.ADMINISTRATOR) !== 0n;
          if (!isAdmin && (memberPerms.permissions & requiredPerm) !== requiredPerm) {
            throw new ForbiddenError(
              'You do not have permission to execute this command',
              'missing_command_permissions'
            );
          }
        }
      }

      const userLocale = (await bridge.getUserLocale?.(userId)) ?? 'en-US';
      const resolvedOptions = coerceCommandOptions(body.options ?? {}, cmdDoc?.options ?? []);
      const isCommandExecute =
        body.type === 'COMMAND_EXECUTE' ||
        body.type === 'command_execute' ||
        Boolean(body.commandId);

      await deps.eventDispatcher.handlePlatformEvent('bot.interaction.created', {
        interactionId,
        token,
        botId: resolvedBotId,
        spaceId: stored.spaceId,
        channelId: body.conversationId,
        conversationId: body.conversationId,
        messageId: targetMessageId,
        targetMessageId,
        targetUserId,
        userId,
        locale: userLocale,
        type: isCommandExecute ? 'COMMAND_EXECUTE' : normalizedType,
        isCommandExecute,
        data: {
          id: targetId,
          customId: targetId,
          values: body.values ?? [],
          commandId: body.commandId ?? (cmdDoc?._id ? cmdDoc._id.toString() : null),
          triggerName,
          commandName: triggerName,
          targetMessageId,
          targetUserId,
          options: resolvedOptions,
          fields: body.fields ?? {},
          parentInteractionId: body.parentInteractionId ?? null,
        },
      });

      return reply.status(201).send({
        interactionId,
        token,
        dispatched: true,
      });
    };

    // Mount both /interactions and /bot-gateway/interactions for clean compatibility
    app.post(
      '/interactions',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'Trigger a bot interaction (button click, select menu, slash command, or modal submit)',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      handleCreateInteraction
    );

    app.post(
      '/bot-gateway/interactions',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'Route a user component click, slash command, or modal submission to the owning bot',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      handleCreateInteraction
    );

    app.get(
      '/channels/:id/commands',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'List installed bot slash commands available in a conversation or space channel',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const conv = await bridge.getConversationMeta(id);
        if (!conv || conv.encryptionLocked) {
          return { commands: [] };
        }

        const db = resolveDb();
        const installs = getBotInstallsCollection(db);
        const installDocs =
          conv.spaceId && (conv.kind === 'channel' || conv.kind === 'thread')
            ? await installs.find({ targetId: conv.spaceId, targetType: 'space' }).toArray()
            : await installs
                .find({
                  targetId: { $in: Array.from(new Set([...(conv.memberIds ?? []), id])) },
                  targetType: 'user',
                })
                .toArray();

        const botIds = Array.from(new Set(installDocs.map((i) => i.botId)));
        if (botIds.length === 0) {
          return { commands: [] };
        }

        const botObjectIds = botIds.filter((b) => ObjectId.isValid(b)).map((b) => new ObjectId(b));
        const botDocs = await getBotsCollection(db)
          .find({ _id: { $in: botObjectIds } })
          .toArray();
        const botMap = new Map(botDocs.map((b) => [b._id!.toString(), b]));

        const commandDocs = await getBotCommandsCollection(db)
          .find({ botId: { $in: botIds } })
          .toArray();

        const commands = commandDocs.map((c) => {
          const bot = botMap.get(c.botId);
          return {
            id: c._id?.toString() ?? `${c.botId}:${c.name}`,
            botId: c.botId,
            botName: bot?.name ?? 'Bot',
            botAvatarUrl: bot?.avatarUrl ?? null,
            name: c.name,
            description: c.description,
            type: c.type ?? 'slash',
            defaultMemberPermissions: c.defaultMemberPermissions ?? '0',
            options: c.options ?? [],
          };
        });

        return { commands };
      }
    );

    app.post(
      '/interactions/:id/:token/callback',
      {
        schema: {
          description: 'Fulfill a pending interaction with a public/ephemeral message or modal prompt',
          tags: ['Interactions'],
        },
      },
      async (request, reply) => {
        pruneExpired();
        const { id, token } = request.params as { id: string; token: string };
        const ctx = pendingInteractions.get(id);
        if (!ctx) {
          throw new NotFoundError('Interaction expired or not found', 'interaction_not_found');
        }
        if (!timingSafeEqualHex(ctx.tokenHash, sha256Hex(token))) {
          throw new UnauthorizedError('Invalid interaction token');
        }
        const body = interactionCallbackBodySchema.parse(request.body ?? {});
        const result = await processInteractionReply({ ctx, body });
        return reply.status(result.statusCode).send(result.payload);
      }
    );

    app.post(
      '/interactions/:id/reply',
      {
        schema: {
          description: 'Fulfill a pending interaction authenticated with Bot token',
          tags: ['Interactions'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        pruneExpired();
        const bot = await botsService.authenticateBotToken(request.headers.authorization);
        const { id } = request.params as { id: string };
        const ctx = pendingInteractions.get(id);
        if (!ctx) {
          throw new NotFoundError('Interaction expired or not found', 'interaction_not_found');
        }
        if (ctx.botId !== bot.botId) {
          throw new ForbiddenError('Interaction does not belong to this bot');
        }
        const body = interactionCallbackBodySchema.parse(request.body ?? {});
        const result = await processInteractionReply({ ctx, body });
        return reply.status(result.statusCode).send(result.payload);
      }
    );

    app.post(
      '/interactions/autocomplete',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'Request dynamic autocomplete choices from a bot for a slash command option',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const body = autocompleteRequestBodySchema.parse(request.body ?? {});
        const userId = request.user!.userId;
        const db = resolveDb();

        if (!ObjectId.isValid(body.botId)) {
          throw new NotFoundError('Bot not found', 'bot_not_found');
        }
        const botDoc = await getBotsCollection(db).findOne({ _id: new ObjectId(body.botId) });
        if (!botDoc) {
          throw new NotFoundError('Bot not found', 'bot_not_found');
        }

        const conv = await bridge.getConversationMeta(body.conversationId);
        if (!conv) {
          throw new NotFoundError('Channel not found', 'channel_not_found');
        }
        if (conv.encryptionLocked) {
          throw new ForbiddenError(
            'Bots cannot process autocomplete inside E2E encrypted channels',
            'channel_encrypted'
          );
        }

        const autocompleteId = `ac_${crypto.randomBytes(10).toString('hex')}`;
        const token = `nb_ac_${crypto.randomBytes(20).toString('hex')}`;

        const choices = await new Promise<AutocompleteChoice[]>((resolve) => {
          const timer = setTimeout(() => {
            pendingAutocompletes.delete(autocompleteId);
            resolve([]);
          }, 3000);
          timer.unref();

          pendingAutocompletes.set(autocompleteId, {
            tokenHash: sha256Hex(token),
            botId: body.botId,
            expiresAt: Date.now() + 10_000,
            resolve,
            timer,
          });

          void deps.eventDispatcher
            .handlePlatformEvent('bot.autocomplete.requested', {
              interactionId: autocompleteId,
              token,
              botId: body.botId,
              spaceId: conv.spaceId ?? null,
              channelId: body.conversationId,
              conversationId: body.conversationId,
              userId,
              type: 'AUTOCOMPLETE_REQUEST',
              data: {
                commandId: body.commandId ?? null,
                commandName: body.commandName,
                focused: {
                  name: body.focusedOption,
                  value: body.focusedValue,
                },
                options: body.options ?? {},
              },
            })
            .then((dispatched) => {
              if (dispatched === 0) {
                const entry = pendingAutocompletes.get(autocompleteId);
                if (entry) {
                  clearTimeout(entry.timer);
                  pendingAutocompletes.delete(autocompleteId);
                  resolve([]);
                }
              }
            })
            .catch(() => {
              const entry = pendingAutocompletes.get(autocompleteId);
              if (entry) {
                clearTimeout(entry.timer);
                pendingAutocompletes.delete(autocompleteId);
                resolve([]);
              }
            });
        });

        return { choices };
      }
    );

    app.post(
      '/interactions/:id/:token/autocomplete',
      {
        schema: {
          description: 'Respond to an AUTOCOMPLETE_REQUEST with up to 25 suggested choices',
          tags: ['Interactions'],
        },
      },
      async (request) => {
        const { id, token } = request.params as { id: string; token: string };
        const entry = pendingAutocompletes.get(id);
        if (!entry) {
          throw new NotFoundError('Autocomplete request expired or not found', 'autocomplete_not_found');
        }
        if (!timingSafeEqualHex(entry.tokenHash, sha256Hex(token))) {
          throw new UnauthorizedError('Invalid autocomplete token');
        }
        const body = autocompleteCallbackBodySchema.parse(request.body ?? {});
        clearTimeout(entry.timer);
        pendingAutocompletes.delete(id);
        entry.resolve(body.choices);
        return { ok: true, count: body.choices.length };
      }
    );
  };
}
