import type { Db } from 'mongodb';
import { getBotAuditLogsCollection, getDb, type BotAuditActionType } from '../../plugins/mongo.js';

export async function recordBotAuditLog(params: {
  db?: Db;
  botId: string;
  actorId: string;
  actionType: BotAuditActionType | string;
  targetId: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    const db = params.db ?? getDb();
    await getBotAuditLogsCollection(db).insertOne({
      botId: params.botId,
      actorId: params.actorId,
      actionType: params.actionType,
      targetId: params.targetId,
      metadata: params.metadata ?? {},
      createdAt: new Date(),
    });
  } catch {
    // Non-blocking audit logging
  }
}
