import type { Db } from 'mongodb';
import { hasPermission } from '@nebron/permissions';
import { getBotInstallsCollection, getDb, type BotInstallDocument } from '../../plugins/mongo.js';
import { ForbiddenError, NotFoundError } from '../../utils/errors.js';
import type { ConversationMeta, PlatformBridge } from '../bridges/platform-bridge.js';

export async function assertSpacePermission(params: {
  db?: Db;
  botId: string;
  spaceId: string;
  requiredBit: bigint;
}): Promise<BotInstallDocument> {
  const installs = getBotInstallsCollection(params.db ?? getDb());
  const install = await installs.findOne({
    botId: params.botId,
    targetId: params.spaceId,
    targetType: 'space',
  });

  if (!install) {
    throw new ForbiddenError('Bot is not installed in this Space', 'bot_not_installed');
  }

  if (!hasPermission(install.permissions, params.requiredBit)) {
    throw new ForbiddenError('Bot lacks required permissions in this Space', 'missing_permissions');
  }

  return install;
}

export async function assertChannelPermission(params: {
  db?: Db;
  bridge: PlatformBridge;
  botId: string;
  channelId: string;
  requiredBit: bigint;
}): Promise<{ conv: ConversationMeta; install: BotInstallDocument }> {
  const conv = await params.bridge.getConversationMeta(params.channelId);
  if (!conv) {
    throw new NotFoundError('Channel not found', 'channel_not_found');
  }

  if (conv.encryptionLocked) {
    throw new ForbiddenError(
      'E2E encryption is enabled on this channel; bots cannot access or send messages here',
      'channel_encrypted'
    );
  }

  const installs = getBotInstallsCollection(params.db ?? getDb());
  let install: BotInstallDocument | null = null;

  if (conv.spaceId && (conv.kind === 'channel' || conv.kind === 'thread')) {
    install = await installs.findOne({
      botId: params.botId,
      targetId: conv.spaceId,
      targetType: 'space',
    });
  } else {
    // DM or group conversation: bot must be installed by a participating user and DM must not be encrypted
    const candidateTargets = Array.from(new Set([...(conv.memberIds ?? []), params.channelId]));
    install = await installs.findOne({
      botId: params.botId,
      targetId: { $in: candidateTargets },
      targetType: 'user',
    });
  }

  if (!install) {
    throw new ForbiddenError('Bot is not installed in this channel or DM', 'bot_not_installed');
  }

  if (!hasPermission(install.permissions, params.requiredBit)) {
    throw new ForbiddenError(
      'Bot lacks required permissions for this action',
      'missing_permissions'
    );
  }

  return { conv, install };
}
