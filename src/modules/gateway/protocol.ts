export const GatewayOpcode = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  PRESENCE_UPDATE: 3,
  VOICE_STATE_UPDATE: 4,
  VOICE_SERVER_UPDATE: 5,
  VOICE_STATE_MODIFY: 6,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export const GatewayIntentBits = {
  GUILDS: 1 << 0, // 1
  GUILD_MEMBERS: 1 << 1, // 2
  GUILD_MESSAGES: 1 << 2, // 4
  MESSAGE_CONTENT: 1 << 3, // 8
  DIRECT_MESSAGES: 1 << 4, // 16
  GUILD_MESSAGE_REACTIONS: 1 << 5, // 32
  INTERACTIONS: 1 << 6, // 64
  VOICE_CONNECT: 1 << 7, // 128
  GUILD_VOICE_STATES: 1 << 8, // 256
} as const;

export const BotFlags = {
  VERIFIED: 1 << 9, // 512
} as const;

export type GatewayEventName =
  | 'READY'
  | 'MESSAGE_CREATE'
  | 'MESSAGE_UPDATE'
  | 'MESSAGE_DELETE'
  | 'MESSAGE_REACTION_ADD'
  | 'MESSAGE_REACTION_REMOVE'
  | 'GUILD_MEMBER_ADD'
  | 'GUILD_MEMBER_REMOVE'
  | 'GUILD_MEMBER_UPDATE'
  | 'GUILD_MEMBER_BAN'
  | 'GUILD_MEMBER_TIMEOUT'
  | 'VOICE_STATE_UPDATE'
  | 'CHANNEL_CREATE'
  | 'CHANNEL_DELETE'
  | 'THREAD_CREATE'
  | 'THREAD_UPDATE'
  | 'INTERACTION_CREATE'
  | 'ACTION_TRIGGERED'
  | 'AUTOCOMPLETE_REQUEST'
  | 'ACTIVITY_LAUNCH'
  | 'ACTIVITY_ACTION'
  | 'ACTIVITY_SCORE'
  | 'ACTIVITY_LEAVE';

export interface GatewayFrame<T = unknown> {
  op: number;
  t?: GatewayEventName | null;
  s?: number | null;
  d?: T;
}

export function hasIntent(flags: number, intentBit: number): boolean {
  return (flags & intentBit) === intentBit;
}

/**
 * Deterministic shard mapping matching standard guild sharding semantics.
 * DM / non-space events always route to shard 0.
 */
export function computeShardId(
  spaceId: string | null | undefined,
  totalShards: number
): number {
  if (!spaceId || totalShards <= 1) return 0;
  let hash = 2166136261;
  for (let i = 0; i < spaceId.length; i += 1) {
    hash ^= spaceId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % totalShards;
}

/**
 * Enforce the critical Nebron E2E rule and MESSAGE_CONTENT intent gating
 * before dispatching any message payload to a bot.
 */
export function buildBotMessageEventData(params: {
  messageId: string;
  conversationId: string;
  spaceId?: string | null;
  channelId?: string | null;
  senderId?: string | null;
  rawContent?: string | null;
  encrypted: boolean;
  botFlags: number;
  at?: string;
}): Record<string, unknown> {
  const timestamp = params.at ?? new Date().toISOString();

  if (params.encrypted) {
    // Critical E2E rule: never forward ciphertext or decrypted text to bots.
    return {
      id: params.messageId,
      messageId: params.messageId,
      channelId: params.conversationId,
      conversationId: params.conversationId,
      spaceId: params.spaceId ?? null,
      guildId: params.spaceId ?? null,
      authorId: params.senderId ?? null,
      content: '[Encrypted]',
      encrypted: true,
      metadataOnly: true,
      summary: 'Encrypted message sent by User',
      timestamp,
    };
  }

  const canReadContent = hasIntent(params.botFlags, GatewayIntentBits.MESSAGE_CONTENT);
  const content = canReadContent ? (params.rawContent ?? '') : '';

  return {
    id: params.messageId,
    messageId: params.messageId,
    channelId: params.conversationId,
    conversationId: params.conversationId,
    spaceId: params.spaceId ?? null,
    guildId: params.spaceId ?? null,
    authorId: params.senderId ?? null,
    content,
    contentRestricted: !canReadContent,
    encrypted: false,
    metadataOnly: false,
    timestamp,
  };
}
