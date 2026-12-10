import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { env } from '../config/env.js';

export interface BotDocument {
  _id?: ObjectId;
  name: string;
  description: string;
  avatarUrl: string | null;
  ownerId: string;
  tokenHash: string;
  clientSecretHash: string;
  flags: number;
  isVerified: boolean;
  isPublic?: boolean;
  featured?: boolean;
  category?: string;
  locale?: string;
  user_app_scopes?: string[];
  isBot: true;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  teamMemberIds?: string[];
  messageCount?: number;
  apiCalls?: number;
  createdAt: Date;
  updatedAt?: Date;
}

export type BotInstallTargetType = 'space' | 'user';

export interface BotInstallDocument {
  _id?: ObjectId;
  botId: string;
  targetId: string;
  targetType: BotInstallTargetType;
  permissions: string;
  user_app_scopes?: string[];
  installedBy: string;
  createdAt: Date;
}

export type BotCommandOptionType =
  | 'USER'
  | 'CHANNEL'
  | 'ROLE'
  | 'STRING'
  | 'INTEGER'
  | 'NUMBER'
  | 'BOOLEAN'
  | 'user'
  | 'channel'
  | 'role'
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean';

export interface BotCommandOptionChoice {
  name: string;
  value: string | number;
}

export interface BotCommandOption {
  name: string;
  description: string;
  type: BotCommandOptionType;
  required?: boolean;
  autocomplete?: boolean;
  choices?: BotCommandOptionChoice[];
}

export type BotCommandType = 'slash' | 'message_context' | 'user_context';

export interface BotCommandDocument {
  _id?: ObjectId;
  botId: string;
  name: string;
  description: string;
  type?: BotCommandType;
  options: BotCommandOption[];
  defaultMemberPermissions: string;
  createdAt?: Date;
}

export interface BotOAuthCodeDocument {
  _id?: ObjectId;
  codeHash: string;
  botId: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  permissions: string;
  targetId?: string;
  targetType?: BotInstallTargetType;
  userId?: string;
  user_app_scopes?: string[];
  expiresAt: Date;
  usedAt?: Date | null;
}

export type BotAuditActionType =
  | 'BAN_MEMBER'
  | 'UNBAN_MEMBER'
  | 'KICK_MEMBER'
  | 'TIMEOUT_MEMBER'
  | 'POST_CREATE'
  | 'COMMENT_CREATE'
  | 'MESSAGE_CREATE'
  | 'MESSAGE_EDIT'
  | 'MESSAGE_DELETE'
  | 'ROLE_UPDATE'
  | 'REACTION_ADD'
  | 'REACTION_REMOVE'
  | 'THREAD_CREATE'
  | 'THREAD_UPDATE'
  | 'NOTIFICATIONS_READ'
  | 'USER_APP_AUTHORIZE'
  | 'USER_APP_REVOKE'
  | 'WEBHOOK_EXECUTE';

export interface BotAuditLogDocument {
  _id?: ObjectId;
  botId: string;
  actorId: string;
  actionType: BotAuditActionType | string;
  targetId: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface BotIncomingWebhookDocument {
  _id?: ObjectId;
  webhookId: string;
  botId: string;
  channelId: string;
  name: string;
  tokenHash: string;
  createdBy: string;
  createdAt: Date;
}

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(
  url: string = env.MONGO_URL
): Promise<{ client: MongoClient; db: Db }> {
  if (client && db) {
    return { client, db };
  }

  client = new MongoClient(url, {
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });

  await client.connect();
  db = client.db();
  await ensureIndexes(db);
  return { client, db };
}

export async function ensureIndexes(database: Db): Promise<void> {
  const bots = database.collection<BotDocument>('bots');
  await bots.createIndex({ ownerId: 1 }, { name: 'idx_bots_ownerId' });
  await bots.createIndex({ tokenHash: 1 }, { unique: true, name: 'idx_bots_tokenHash_unique' });

  const installs = database.collection<BotInstallDocument>('bot_installs');
  await installs.createIndex(
    { botId: 1, targetId: 1 },
    { unique: true, name: 'idx_bot_installs_bot_target_unique' }
  );
  await installs.createIndex(
    { targetId: 1, targetType: 1 },
    { name: 'idx_bot_installs_target_type' }
  );

  const commands = database.collection<BotCommandDocument>('bot_commands');
  await commands.createIndex(
    { botId: 1, name: 1 },
    { unique: true, name: 'idx_bot_commands_bot_name_unique' }
  );

  const oauthCodes = database.collection<BotOAuthCodeDocument>('bot_oauth_codes');
  await oauthCodes.createIndex(
    { codeHash: 1 },
    { unique: true, name: 'idx_bot_oauth_codes_codeHash_unique' }
  );
  await oauthCodes.createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0, name: 'idx_bot_oauth_codes_ttl' }
  );

  const auditLogs = database.collection<BotAuditLogDocument>('bot_audit_logs');
  await auditLogs.createIndex({ botId: 1, createdAt: -1 }, { name: 'idx_bot_audit_bot_created' });
  await auditLogs.createIndex({ botId: 1, actionType: 1 }, { name: 'idx_bot_audit_bot_action' });

  const incomingWebhooks = database.collection<BotIncomingWebhookDocument>('bot_incoming_webhooks');
  await incomingWebhooks.createIndex(
    { webhookId: 1 },
    { unique: true, name: 'idx_bot_webhooks_id_unique' }
  );
  await incomingWebhooks.createIndex({ botId: 1 }, { name: 'idx_bot_webhooks_botId' });
}

export function getDb(): Db {
  if (!db) {
    throw new Error('MongoDB is not connected. Call connectMongo() first.');
  }
  return db;
}

export function getBotsCollection(database: Db = getDb()): Collection<BotDocument> {
  return database.collection<BotDocument>('bots');
}

export function getBotInstallsCollection(
  database: Db = getDb()
): Collection<BotInstallDocument> {
  return database.collection<BotInstallDocument>('bot_installs');
}

export function getBotCommandsCollection(
  database: Db = getDb()
): Collection<BotCommandDocument> {
  return database.collection<BotCommandDocument>('bot_commands');
}

export function getBotOAuthCodesCollection(
  database: Db = getDb()
): Collection<BotOAuthCodeDocument> {
  return database.collection<BotOAuthCodeDocument>('bot_oauth_codes');
}

export function getBotAuditLogsCollection(
  database: Db = getDb()
): Collection<BotAuditLogDocument> {
  return database.collection<BotAuditLogDocument>('bot_audit_logs');
}

export function getBotIncomingWebhooksCollection(
  database: Db = getDb()
): Collection<BotIncomingWebhookDocument> {
  return database.collection<BotIncomingWebhookDocument>('bot_incoming_webhooks');
}

export async function isMongoHealthy(): Promise<boolean> {
  if (!db) return false;
  try {
    const res = await db.command({ ping: 1 });
    return res.ok === 1;
  } catch {
    return false;
  }
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}
