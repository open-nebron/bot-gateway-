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
  installedBy: string;
  createdAt: Date;
}

export interface BotCommandOption {
  name: string;
  description: string;
  type: 'string' | 'integer' | 'boolean' | 'user' | 'channel';
  required?: boolean;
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
  expiresAt: Date;
  usedAt?: Date | null;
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
