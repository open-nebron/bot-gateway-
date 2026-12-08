import { ObjectId, type Db } from 'mongodb';
import { parsePermissions, serializePermissions } from '@nebron/permissions';
import {
  getBotCommandsCollection,
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
  type BotCommandOption,
  type BotDocument,
  type BotInstallDocument,
  type BotInstallTargetType,
} from '../../plugins/mongo.js';
import type { AuthBot } from '../../plugins/jwt.js';
import {
  generateBotToken,
  generateClientSecret,
  sha256Hex,
} from '../../utils/crypto.js';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../../utils/errors.js';

export interface SerializedBot {
  id: string;
  name: string;
  description: string;
  avatarUrl: string | null;
  ownerId: string;
  flags: number;
  isVerified: boolean;
  isBot: true;
  webhookUrl: string | null;
  createdAt: string;
}

export function serializeBot(doc: BotDocument): SerializedBot {
  return {
    id: doc._id!.toString(),
    name: doc.name,
    description: doc.description,
    avatarUrl: doc.avatarUrl ?? null,
    ownerId: doc.ownerId,
    flags: doc.flags,
    isVerified: Boolean(doc.isVerified),
    isBot: true,
    webhookUrl: doc.webhookUrl ?? null,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
  };
}

export class BotsService {
  private readonly customDb?: Db;

  constructor(customDb?: Db) {
    this.customDb = customDb;
  }

  private db() {
    return this.customDb ?? getDb();
  }

  async createBot(params: {
    ownerId: string;
    name: string;
    description?: string;
    avatarUrl?: string | null;
    flags?: number;
  }): Promise<{ bot: SerializedBot; token: string; clientSecret: string }> {
    const token = generateBotToken();
    const clientSecret = generateClientSecret();
    const now = new Date();

    const doc: BotDocument = {
      name: params.name.trim(),
      description: (params.description ?? '').trim(),
      avatarUrl: params.avatarUrl ?? null,
      ownerId: params.ownerId,
      tokenHash: sha256Hex(token),
      clientSecretHash: sha256Hex(clientSecret),
      flags: params.flags ?? 0,
      isVerified: false,
      isBot: true,
      webhookUrl: null,
      teamMemberIds: [params.ownerId],
      createdAt: now,
      updatedAt: now,
    };

    const res = await getBotsCollection(this.db()).insertOne(doc);
    doc._id = res.insertedId;

    return {
      bot: serializeBot(doc),
      token,
      clientSecret,
    };
  }

  async listOwnedBots(userId: string): Promise<SerializedBot[]> {
    const docs = await getBotsCollection(this.db())
      .find({ $or: [{ ownerId: userId }, { teamMemberIds: userId }] })
      .sort({ createdAt: -1 })
      .toArray();
    return docs.map(serializeBot);
  }

  async getBotById(botId: string): Promise<SerializedBot> {
    if (!ObjectId.isValid(botId)) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const doc = await getBotsCollection(this.db()).findOne({ _id: new ObjectId(botId) });
    if (!doc) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    return serializeBot(doc);
  }

  async authenticateBotToken(rawAuthHeader: string | undefined): Promise<AuthBot> {
    if (!rawAuthHeader) {
      throw new UnauthorizedError('Missing Authorization header');
    }

    let token = '';
    if (rawAuthHeader.startsWith('Bot ')) {
      token = rawAuthHeader.slice('Bot '.length).trim();
    } else if (rawAuthHeader.startsWith('Bearer ')) {
      token = rawAuthHeader.slice('Bearer '.length).trim();
    } else {
      throw new UnauthorizedError('Authorization header must use Bot or Bearer scheme');
    }

    if (!token) {
      throw new UnauthorizedError('Missing bot token');
    }

    const hash = sha256Hex(token);
    const bot = await getBotsCollection(this.db()).findOne({ tokenHash: hash });
    if (!bot || !bot._id) {
      throw new UnauthorizedError('Invalid bot token');
    }

    return {
      botId: bot._id.toString(),
      name: bot.name,
      ownerId: bot.ownerId,
      flags: bot.flags,
      isVerified: Boolean(bot.isVerified),
      isBot: true,
      avatarUrl: bot.avatarUrl ?? null,
    };
  }

  async installBot(params: {
    botId: string;
    targetId: string;
    targetType: BotInstallTargetType;
    permissions: string | bigint | number;
    installedBy: string;
  }): Promise<BotInstallDocument> {
    if (!ObjectId.isValid(params.botId)) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const bot = await getBotsCollection(this.db()).findOne({ _id: new ObjectId(params.botId) });
    if (!bot) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }

    const serializedPerms = serializePermissions(parsePermissions(params.permissions));
    const now = new Date();
    const installs = getBotInstallsCollection(this.db());

    const updated = await installs.findOneAndUpdate(
      { botId: params.botId, targetId: params.targetId },
      {
        $set: {
          targetType: params.targetType,
          permissions: serializedPerms,
          installedBy: params.installedBy,
        },
        $setOnInsert: {
          botId: params.botId,
          targetId: params.targetId,
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return updated!;
  }

  async upsertCommand(params: {
    botId: string;
    actorUserId: string;
    name: string;
    description: string;
    options?: BotCommandOption[];
    defaultMemberPermissions?: string;
  }) {
    if (!ObjectId.isValid(params.botId)) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const bot = await getBotsCollection(this.db()).findOne({ _id: new ObjectId(params.botId) });
    if (!bot) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const isTeam =
      bot.ownerId === params.actorUserId || (bot.teamMemberIds ?? []).includes(params.actorUserId);
    if (!isTeam) {
      throw new ForbiddenError('Only the bot owner or team can register commands');
    }

    const perms = serializePermissions(parsePermissions(params.defaultMemberPermissions ?? '0'));
    const normalizedName = params.name.trim().toLowerCase();
    const updated = await getBotCommandsCollection(this.db()).findOneAndUpdate(
      { botId: params.botId, name: normalizedName },
      {
        $set: {
          description: params.description.trim(),
          options: params.options ?? [],
          defaultMemberPermissions: perms,
        },
        $setOnInsert: {
          botId: params.botId,
          name: normalizedName,
          createdAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return updated;
  }

  async listCommands(botId: string) {
    return getBotCommandsCollection(this.db()).find({ botId }).toArray();
  }

  async updateWebhook(params: {
    botId: string;
    actorUserId?: string;
    url: string | null;
    secret?: string | null;
    skipOwnerCheck?: boolean;
  }): Promise<SerializedBot> {
    if (!ObjectId.isValid(params.botId)) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const bots = getBotsCollection(this.db());
    const bot = await bots.findOne({ _id: new ObjectId(params.botId) });
    if (!bot) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }

    if (!params.skipOwnerCheck && params.actorUserId) {
      const isTeam =
        bot.ownerId === params.actorUserId ||
        (bot.teamMemberIds ?? []).includes(params.actorUserId);
      if (!isTeam) {
        throw new ForbiddenError('Only the bot owner or team can update webhook settings');
      }
    }

    const updated = await bots.findOneAndUpdate(
      { _id: new ObjectId(params.botId) },
      {
        $set: {
          webhookUrl: params.url,
          webhookSecret: params.url ? (params.secret ?? bot.webhookSecret ?? null) : null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    return serializeBot(updated!);
  }
}

export const defaultBotsService = new BotsService();
