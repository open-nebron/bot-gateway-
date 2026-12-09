import { ObjectId, type Db } from 'mongodb';
import { parsePermissions, serializePermissions } from '@nebron/permissions';
import {
  getBotCommandsCollection,
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
  type BotCommandOption,
  type BotCommandType,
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
  teamMemberIds: string[];
  flags: number;
  isVerified: boolean;
  isPublic: boolean;
  featured: boolean;
  category: string;
  locale: string;
  user_app_scopes: string[];
  isBot: true;
  webhookUrl: string | null;
  messageCount: number;
  apiCalls: number;
  createdAt: string;
}

export function serializeBot(doc: BotDocument): SerializedBot {
  return {
    id: doc._id!.toString(),
    name: doc.name,
    description: doc.description,
    avatarUrl: doc.avatarUrl ?? null,
    ownerId: doc.ownerId,
    teamMemberIds: Array.isArray(doc.teamMemberIds) ? doc.teamMemberIds : [doc.ownerId],
    flags: doc.flags,
    isVerified: Boolean(doc.isVerified) || (doc.flags & (1 << 9)) === (1 << 9),
    isPublic: Boolean(doc.isPublic),
    featured: Boolean(doc.featured),
    category: doc.category || 'Utility',
    locale: doc.locale || 'en-US',
    user_app_scopes: Array.isArray(doc.user_app_scopes) ? doc.user_app_scopes : [],
    isBot: true,
    webhookUrl: doc.webhookUrl ?? null,
    messageCount: doc.messageCount ?? 0,
    apiCalls: doc.apiCalls ?? 0,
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
    user_app_scopes?: string[];
    isPublic?: boolean;
    featured?: boolean;
    category?: string;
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
      isPublic: Boolean(params.isPublic),
      featured: Boolean(params.featured),
      category: params.category?.trim() || 'Utility',
      user_app_scopes: Array.isArray(params.user_app_scopes) ? params.user_app_scopes : [],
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

  async hasSpaceInstall(botId: string, spaceId: string): Promise<boolean> {
    const existing = await getBotInstallsCollection(this.db()).findOne({
      botId,
      targetId: spaceId,
      targetType: 'space',
    });
    return Boolean(existing);
  }

  async countSpaceInstalls(botId: string): Promise<number> {
    return getBotInstallsCollection(this.db()).countDocuments({
      botId,
      targetType: 'space',
    });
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
    user_app_scopes?: string[];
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
          ...(params.user_app_scopes !== undefined
            ? { user_app_scopes: params.user_app_scopes }
            : {}),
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
    type?: BotCommandType;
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
    const cmdType: BotCommandType = params.type ?? 'slash';
    const updated = await getBotCommandsCollection(this.db()).findOneAndUpdate(
      { botId: params.botId, name: normalizedName },
      {
        $set: {
          description: params.description.trim(),
          type: cmdType,
          options: cmdType === 'slash' ? (params.options ?? []) : [],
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

  private async assertTeamAccess(botId: string, actorUserId: string): Promise<BotDocument> {
    if (!ObjectId.isValid(botId)) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const bot = await getBotsCollection(this.db()).findOne({ _id: new ObjectId(botId) });
    if (!bot) {
      throw new NotFoundError('Bot not found', 'bot_not_found');
    }
    const isTeam =
      bot.ownerId === actorUserId || (bot.teamMemberIds ?? []).includes(actorUserId);
    if (!isTeam) {
      throw new ForbiddenError('Only the bot owner or team can manage this bot');
    }
    return bot;
  }

  async getManageableBot(botId: string, actorUserId: string): Promise<SerializedBot> {
    const bot = await this.assertTeamAccess(botId, actorUserId);
    return serializeBot(bot);
  }

  async updateBot(params: {
    botId: string;
    actorUserId: string;
    name?: string;
    description?: string;
    avatarUrl?: string | null;
    flags?: number;
    user_app_scopes?: string[];
    isPublic?: boolean;
    featured?: boolean;
    category?: string;
  }): Promise<SerializedBot> {
    await this.assertTeamAccess(params.botId, params.actorUserId);
    const $set: Partial<BotDocument> = { updatedAt: new Date() };
    if (params.name !== undefined) $set.name = params.name.trim();
    if (params.description !== undefined) $set.description = params.description.trim();
    if (params.avatarUrl !== undefined) $set.avatarUrl = params.avatarUrl;
    if (params.flags !== undefined) $set.flags = params.flags;
    if (params.user_app_scopes !== undefined) $set.user_app_scopes = params.user_app_scopes;
    if (params.isPublic !== undefined) $set.isPublic = params.isPublic;
    if (params.featured !== undefined) $set.featured = params.featured;
    if (params.category !== undefined) $set.category = params.category.trim();

    const updated = await getBotsCollection(this.db()).findOneAndUpdate(
      { _id: new ObjectId(params.botId) },
      { $set },
      { returnDocument: 'after' }
    );
    return serializeBot(updated!);
  }

  async regenerateToken(botId: string, actorUserId: string): Promise<{ token: string; bot: SerializedBot }> {
    await this.assertTeamAccess(botId, actorUserId);
    const token = generateBotToken();
    const updated = await getBotsCollection(this.db()).findOneAndUpdate(
      { _id: new ObjectId(botId) },
      {
        $set: {
          tokenHash: sha256Hex(token),
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );
    return { token, bot: serializeBot(updated!) };
  }

  async deleteCommand(botId: string, actorUserId: string, name: string): Promise<void> {
    await this.assertTeamAccess(botId, actorUserId);
    const res = await getBotCommandsCollection(this.db()).deleteOne({
      botId,
      name: name.trim().toLowerCase(),
    });
    if (res.deletedCount === 0) {
      throw new NotFoundError('Slash command not found', 'command_not_found');
    }
  }

  async addTeamMember(botId: string, actorUserId: string, memberUserId: string): Promise<SerializedBot> {
    await this.assertTeamAccess(botId, actorUserId);
    const cleanId = memberUserId.trim();
    const updated = await getBotsCollection(this.db()).findOneAndUpdate(
      { _id: new ObjectId(botId) },
      {
        $addToSet: { teamMemberIds: cleanId } as any,
        $set: { updatedAt: new Date() },
      },
      { returnDocument: 'after' }
    );
    return serializeBot(updated!);
  }

  async removeTeamMember(botId: string, actorUserId: string, memberUserId: string): Promise<SerializedBot> {
    const bot = await this.assertTeamAccess(botId, actorUserId);
    if (bot.ownerId === memberUserId) {
      throw new ForbiddenError('Cannot remove the primary bot owner');
    }
    const updated = await getBotsCollection(this.db()).findOneAndUpdate(
      { _id: new ObjectId(botId) },
      {
        $pull: { teamMemberIds: memberUserId } as any,
        $set: { updatedAt: new Date() },
      },
      { returnDocument: 'after' }
    );
    return serializeBot(updated!);
  }

  async incrementStats(botId: string, deltas: { apiCalls?: number; messageCount?: number }): Promise<void> {
    if (!ObjectId.isValid(botId)) return;
    const $inc: Record<string, number> = {};
    if (deltas.apiCalls) $inc.apiCalls = deltas.apiCalls;
    if (deltas.messageCount) $inc.messageCount = deltas.messageCount;
    if (Object.keys($inc).length === 0) return;

    await getBotsCollection(this.db())
      .updateOne(
        { _id: new ObjectId(botId) },
        { $inc } as any
      )
      .catch(() => {});
  }
}

export const defaultBotsService = new BotsService();
