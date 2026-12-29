import { env } from '../../config/env.js';
import { AppError, ServiceUnavailableError } from '../../utils/errors.js';

export interface ConversationMeta {
  id: string;
  kind: string;
  name?: string | null;
  spaceId?: string | null;
  channelId?: string | null;
  memberIds: string[];
  encryptionLocked: boolean;
}

export interface BotAttachmentInput {
  fileKey: string;
  filename: string;
  contentType?: string;
  size?: number;
}

export interface BotMessagePayload {
  senderId: string;
  content?: string;
  cards?: Array<Record<string, unknown>>;
  panels?: Array<Record<string, unknown>>;
  embeds?: Array<Record<string, unknown>>;
  components?: Array<Record<string, unknown>>;
  attachments?: BotAttachmentInput[];
  botName?: string;
  botAvatarUrl?: string | null;
  interactionId?: string;
  replyToId?: string | null;
  ephemeral?: boolean;
  targetUserId?: string;
}

export interface BotModalPayload {
  targetUserId: string;
  interactionId: string;
  botId: string;
  botName?: string;
  conversationId: string;
  id?: string;
  customId: string;
  title: string;
  fields: Array<Record<string, unknown>>;
  form?: Record<string, unknown>;
}

export interface PlatformBridge {
  getConversationMeta(conversationId: string): Promise<ConversationMeta | null>;
  sendBotMessage(conversationId: string, payload: BotMessagePayload): Promise<Record<string, unknown>>;
  editBotMessage(
    conversationId: string,
    messageId: string,
    payload: BotMessagePayload
  ): Promise<Record<string, unknown>>;
  deleteMessage(conversationId: string, messageId: string): Promise<void>;
  triggerTyping(conversationId: string, botId: string): Promise<void>;
  addBotReaction(
    conversationId: string,
    messageId: string,
    emoji: string,
    botId: string
  ): Promise<void>;
  removeBotReaction(
    conversationId: string,
    messageId: string,
    emoji: string,
    botId: string
  ): Promise<void>;
  sendBotDirectMessage(
    userId: string,
    payload: BotMessagePayload
  ): Promise<{ conversationId: string; message: Record<string, unknown> }>;
  checkUserSharesSpace(userId: string, spaceIds: string[]): Promise<boolean>;
  getUserDmPolicy(userId: string): Promise<'everyone' | 'known' | 'nobody'>;
  getUserProfile(userId: string): Promise<Record<string, unknown> | null>;
  getUserLocale?(userId: string): Promise<string>;
  getSpaceMemberPermissions?(
    spaceId: string,
    userId: string
  ): Promise<{ isMember: boolean; isOwner: boolean; permissions: bigint }>;
  createBotThread(
    conversationId: string,
    messageId: string,
    payload: { senderId: string; name: string; autoArchive?: number }
  ): Promise<Record<string, unknown>>;
  addMemberRole(
    spaceId: string,
    userId: string,
    roleId: string,
    actorId: string
  ): Promise<Record<string, unknown>>;
  removeMemberRole(
    spaceId: string,
    userId: string,
    roleId: string,
    actorId: string
  ): Promise<Record<string, unknown>>;
  banMember(
    spaceId: string,
    userId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void>;
  unbanMember(spaceId: string, userId: string, actorId: string): Promise<void>;
  kickMember(
    spaceId: string,
    userId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void>;
  timeoutMember(
    spaceId: string,
    userId: string,
    actorId: string,
    communicationDisabledUntil: string | null,
    reason?: string | null
  ): Promise<Record<string, unknown>>;
  openBotModal(payload: BotModalPayload): Promise<void>;
  installBotInSpace(params: {
    spaceId: string;
    botId: string;
    name: string;
    avatarUrl?: string | null;
    permissions: string;
    addedBy: string;
  }): Promise<{ spaceId: string; botId: string; encryptionEnabled: boolean; installed: boolean }>;
  mintUserAppAccessToken(params: {
    userId: string;
    botId: string;
    scopes: string[];
  }): Promise<string>;
  createUserAppPost(params: {
    authorId: string;
    body: string;
    imageKey?: string | null;
    viaBotId: string;
    viaBotName?: string | null;
  }): Promise<Record<string, unknown>>;
  createUserAppComment(params: {
    authorId: string;
    postId: string;
    body: string;
    parentCommentId?: string | null;
    viaBotId: string;
    viaBotName?: string | null;
  }): Promise<Record<string, unknown>>;
  getUserUnreadNotifications(params: {
    userId: string;
    limit?: number;
    before?: string;
  }): Promise<Record<string, unknown>>;
  sendUserAppMessage(
    conversationId: string,
    payload: BotMessagePayload & { viaBotId: string; viaBotName?: string | null }
  ): Promise<Record<string, unknown>>;
  createBotUploadSlot?(params: {
    botId: string;
    filename: string;
    contentType?: string;
    maxBytes?: number;
  }): Promise<{
    uploadUrl: string;
    method: string;
    postUrl?: string;
    fields?: Record<string, string>;
    fileKey: string;
    filename: string;
    publicUrl?: string | null;
    expiresAt: string;
    maxBytes: number;
  }>;
  updateBotThread?(
    threadId: string,
    payload: { senderId: string; archived?: boolean; locked?: boolean }
  ): Promise<Record<string, unknown>>;
  listActiveVoiceUsers?(): Promise<
    Array<{
      userId: string;
      spaceId: string;
      channelId: string;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }>
  >;
}

async function parseErrorAndThrow(res: Response, fallbackMsg: string): Promise<never> {
  let code = 'upstream_error';
  let message = fallbackMsg;
  try {
    const json = (await res.json()) as { error?: { code?: string; message?: string }; message?: string };
    code = json?.error?.code || code;
    message = json?.error?.message || json?.message || message;
  } catch {
    // Ignore non-JSON error bodies
  }
  throw new AppError(res.status, code, message);
}

export class HttpPlatformBridge implements PlatformBridge {
  private readonly chatUrl: string;
  private readonly spacesUrl: string;
  private readonly coreUrl: string;
  private readonly voiceUrl: string;
  private readonly authUrl: string;
  private readonly notificationsUrl: string;
  private readonly internalToken: string;

  constructor(options: {
    chatUrl?: string;
    spacesUrl?: string;
    coreUrl?: string;
    voiceUrl?: string;
    authUrl?: string;
    notificationsUrl?: string;
    internalToken?: string;
  } = {}) {
    this.chatUrl = (options.chatUrl ?? env.CHAT_URL).replace(/\/+$/, '');
    this.spacesUrl = (options.spacesUrl ?? env.SPACES_URL).replace(/\/+$/, '');
    this.coreUrl = (options.coreUrl ?? env.CORE_URL).replace(/\/+$/, '');
    this.voiceUrl = (options.voiceUrl ?? env.VOICE_URL).replace(/\/+$/, '');
    this.authUrl = (options.authUrl ?? env.AUTH_URL).replace(/\/+$/, '');
    this.notificationsUrl = (options.notificationsUrl ?? env.NOTIFICATIONS_URL).replace(/\/+$/, '');
    this.internalToken = options.internalToken ?? env.INTERNAL_TOKEN;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-internal-token': this.internalToken,
    };
  }

  async getConversationMeta(conversationId: string): Promise<ConversationMeta | null> {
    // Space channels (including voice channels) use 24-hex MongoDB ObjectIds, while
    // chat-service conversations use ScyllaDB UUIDs. Calling chat-service first with
    // an ObjectId fails with 500 ("Invalid string representation of Uuid"), bypassing
    // the fallback below. Resolve ObjectIds from spaces-service first.
    if (/^[0-9a-fA-F]{24}$/.test(conversationId)) {
      try {
        const spRes = await fetch(
          `${this.spacesUrl}/internal/channels/${encodeURIComponent(conversationId)}`,
          {
            headers: { 'x-internal-token': this.internalToken },
            signal: AbortSignal.timeout(3000),
          }
        );
        if (spRes.ok) {
          const meta = (await spRes.json()) as {
            id: string;
            spaceId: string;
            kind: string;
            conversationId?: string | null;
          };
          return {
            id: meta.conversationId ?? meta.id,
            kind: 'channel',
            name: meta.kind,
            spaceId: meta.spaceId,
            channelId: meta.id,
            memberIds: [],
            encryptionLocked: false,
          };
        }
        if (spRes.status === 404) {
          return null;
        }
      } catch {
        // Fall through to chat-service lookup
      }
    }

    let res: Response;
    try {
      res = await fetch(
        `${this.chatUrl}/internal/conversations/${encodeURIComponent(conversationId)}`,
        {
          headers: { 'x-internal-token': this.internalToken },
          signal: AbortSignal.timeout(3000),
        }
      );
    } catch {
      throw new ServiceUnavailableError('Chat service unavailable');
    }

    if (res.status === 404) return null;
    if (!res.ok) {
      await parseErrorAndThrow(res, `Failed loading conversation ${conversationId}`);
    }
    const json = (await res.json()) as { conversation?: ConversationMeta };
    return json.conversation ?? null;
  }

  async sendBotMessage(
    conversationId: string,
    payload: BotMessagePayload
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to send bot message');
    }
    const json = (await res.json()) as { data?: Record<string, unknown> };
    return json.data ?? {};
  }

  async editBotMessage(
    conversationId: string,
    messageId: string,
    payload: BotMessagePayload
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to edit bot message');
    }
    const json = (await res.json()) as { data?: Record<string, unknown> };
    return json.data ?? {};
  }

  async deleteMessage(conversationId: string, messageId: string): Promise<void> {
    const res = await fetch(
      `${this.chatUrl}/internal/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'DELETE',
        headers: { 'x-internal-token': this.internalToken },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to delete message');
    }
  }

  async triggerTyping(conversationId: string, botId: string): Promise<void> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/typing`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ senderId: botId }),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok && res.status !== 204) {
      await parseErrorAndThrow(res, 'Failed to trigger typing indicator');
    }
  }

  async addBotReaction(
    conversationId: string,
    messageId: string,
    emoji: string,
    botId: string
  ): Promise<void> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
      {
        method: 'PUT',
        headers: this.headers(),
        body: JSON.stringify({ senderId: botId }),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok && res.status !== 204) {
      await parseErrorAndThrow(res, 'Failed to add bot reaction');
    }
  }

  async removeBotReaction(
    conversationId: string,
    messageId: string,
    emoji: string,
    botId: string
  ): Promise<void> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
        body: JSON.stringify({ senderId: botId }),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok && res.status !== 204) {
      await parseErrorAndThrow(res, 'Failed to remove bot reaction');
    }
  }

  async sendBotDirectMessage(
    userId: string,
    payload: BotMessagePayload
  ): Promise<{ conversationId: string; message: Record<string, unknown> }> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/users/${encodeURIComponent(userId)}/messages`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to send bot DM');
    }
    const json = (await res.json()) as { data?: Record<string, unknown>; conversationId?: string };
    return {
      conversationId: json.conversationId ?? String(json.data?.conversationId ?? ''),
      message: json.data ?? {},
    };
  }

  async checkUserSharesSpace(userId: string, spaceIds: string[]): Promise<boolean> {
    if (spaceIds.length === 0) return false;
    const res = await fetch(`${this.spacesUrl}/internal/spaces/check-user-membership`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ userId, spaceIds }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed checking shared Space membership');
    }
    const json = (await res.json()) as { sharesSpace?: boolean };
    return Boolean(json.sharesSpace);
  }

  async getUserProfile(userId: string): Promise<Record<string, unknown> | null> {
    let res: Response;
    try {
      res = await fetch(`${this.coreUrl}/users/${encodeURIComponent(userId)}`, {
        method: 'GET',
        headers: { 'x-internal-token': this.internalToken },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      return null;
    }
    if (res.status === 404 || !res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    return {
      id: String(json.userId ?? userId),
      userId: String(json.userId ?? userId),
      username: (json.username as string | undefined) ?? null,
      name: (json.name as string | undefined) ?? null,
      avatarUrl: (json.avatarUrl as string | undefined) ?? null,
      verified: Boolean(json.verified),
      isBot: false,
      locale:
        (typeof json.locale === 'string' && json.locale) ||
        (typeof json.language === 'string' && json.language) ||
        'en-US',
      messageRequestPolicy: (json.messageRequestPolicy as string | undefined) ?? 'known',
    };
  }

  async getUserLocale(userId: string): Promise<string> {
    const profile = await this.getUserProfile(userId);
    const loc = profile?.locale;
    return typeof loc === 'string' && loc.trim() ? loc.trim() : 'en-US';
  }

  async getSpaceMemberPermissions(
    spaceId: string,
    userId: string
  ): Promise<{ isMember: boolean; isOwner: boolean; permissions: bigint }> {
    let res: Response;
    try {
      res = await fetch(
        `${this.spacesUrl}/spaces/${encodeURIComponent(spaceId)}/permissions/${encodeURIComponent(userId)}`,
        {
          method: 'GET',
          headers: { 'x-internal-token': this.internalToken },
          signal: AbortSignal.timeout(3000),
        }
      );
    } catch {
      return { isMember: false, isOwner: false, permissions: 0n };
    }
    if (!res.ok) {
      return { isMember: false, isOwner: false, permissions: 0n };
    }
    const json = (await res.json()) as {
      isMember?: boolean;
      isOwner?: boolean;
      permissions?: string | number;
    };
    let permissions = 0n;
    try {
      permissions = BigInt(json.permissions ?? '0');
    } catch {
      permissions = 0n;
    }
    return {
      isMember: Boolean(json.isMember),
      isOwner: Boolean(json.isOwner),
      permissions,
    };
  }

  async getUserDmPolicy(userId: string): Promise<'everyone' | 'known' | 'nobody'> {
    const profile = await this.getUserProfile(userId);
    const policy = profile?.messageRequestPolicy;
    if (policy === 'everyone' || policy === 'known' || policy === 'nobody') {
      return policy;
    }
    return 'known';
  }

  async createBotThread(
    conversationId: string,
    messageId: string,
    payload: { senderId: string; name: string; autoArchive?: number }
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/channels/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/threads`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to create thread');
    }
    const json = (await res.json()) as { thread?: Record<string, unknown> };
    return json.thread ?? {};
  }

  async addMemberRole(
    spaceId: string,
    userId: string,
    roleId: string,
    actorId: string
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'PUT',
        headers: this.headers(),
        body: JSON.stringify({ actorId }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to assign member role');
    }
    const json = (await res.json()) as { member?: Record<string, unknown> };
    return json.member ?? {};
  }

  async removeMemberRole(
    spaceId: string,
    userId: string,
    roleId: string,
    actorId: string
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
        body: JSON.stringify({ actorId }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to remove member role');
    }
    const json = (await res.json()) as { member?: Record<string, unknown> };
    return json.member ?? {};
  }

  async banMember(
    spaceId: string,
    userId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/bans/${encodeURIComponent(userId)}`,
      {
        method: 'PUT',
        headers: this.headers(),
        body: JSON.stringify({ actorId, reason: reason ?? null }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to ban member');
    }
  }

  async unbanMember(spaceId: string, userId: string, actorId: string): Promise<void> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/bans/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
        body: JSON.stringify({ actorId }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok && res.status !== 204) {
      await parseErrorAndThrow(res, 'Failed to unban member');
    }
  }

  async kickMember(
    spaceId: string,
    userId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
        headers: this.headers(),
        body: JSON.stringify({ actorId, reason: reason ?? null }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok && res.status !== 204) {
      await parseErrorAndThrow(res, 'Failed to kick member');
    }
  }

  async timeoutMember(
    spaceId: string,
    userId: string,
    actorId: string,
    communicationDisabledUntil: string | null,
    reason?: string | null
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({
          actorId,
          communication_disabled_until: communicationDisabledUntil,
          reason: reason ?? null,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to update member timeout');
    }
    const json = (await res.json()) as { member?: Record<string, unknown> };
    return json.member ?? {};
  }

  async openBotModal(payload: BotModalPayload): Promise<void> {
    const res = await fetch(`${this.chatUrl}/internal/bot/modals`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed opening bot modal');
    }
  }

  async installBotInSpace(params: {
    spaceId: string;
    botId: string;
    name: string;
    avatarUrl?: string | null;
    permissions: string;
    addedBy: string;
  }): Promise<{ spaceId: string; botId: string; encryptionEnabled: boolean; installed: boolean }> {
    const res = await fetch(
      `${this.spacesUrl}/internal/spaces/${encodeURIComponent(params.spaceId)}/bots`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          botId: params.botId,
          name: params.name,
          avatarUrl: params.avatarUrl ?? null,
          permissions: params.permissions,
          addedBy: params.addedBy,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed adding bot to Space');
    }
    return (await res.json()) as {
      spaceId: string;
      botId: string;
      encryptionEnabled: boolean;
      installed: boolean;
    };
  }

  async mintUserAppAccessToken(params: {
    userId: string;
    botId: string;
    scopes: string[];
  }): Promise<string> {
    const res = await fetch(`${this.authUrl}/internal/oauth2/user-app-token`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed to mint User App access token');
    }
    const json = (await res.json()) as { access_token?: string };
    if (!json.access_token) {
      throw new AppError(502, 'upstream_error', 'Auth service omitted access_token');
    }
    return json.access_token;
  }

  async createUserAppPost(params: {
    authorId: string;
    body: string;
    imageKey?: string | null;
    viaBotId: string;
    viaBotName?: string | null;
  }): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.coreUrl}/internal/user-app/posts`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed creating post via User App');
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async createUserAppComment(params: {
    authorId: string;
    postId: string;
    body: string;
    parentCommentId?: string | null;
    viaBotId: string;
    viaBotName?: string | null;
  }): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.coreUrl}/internal/user-app/comments`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed creating comment via User App');
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async getUserUnreadNotifications(params: {
    userId: string;
    limit?: number;
    before?: string;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    qs.set('unreadOnly', 'true');
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.before) qs.set('before', params.before);

    const res = await fetch(
      `${this.notificationsUrl}/internal/users/${encodeURIComponent(params.userId)}/notifications?${qs.toString()}`,
      {
        method: 'GET',
        headers: { 'x-internal-token': this.internalToken },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed fetching unread notifications via User App');
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async sendUserAppMessage(
    conversationId: string,
    payload: BotMessagePayload & { viaBotId: string; viaBotName?: string | null }
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.chatUrl}/internal/user-app/channels/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed sending message via User App');
    }
    const json = (await res.json()) as { data?: Record<string, unknown> };
    return json.data ?? {};
  }

  async createBotUploadSlot(params: {
    botId: string;
    filename: string;
    contentType?: string;
    maxBytes?: number;
  }) {
    const res = await fetch(`${this.coreUrl}/internal/bot/upload-slot`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed requesting presigned upload slot');
    }
    return (await res.json()) as {
      uploadUrl: string;
      method: string;
      postUrl?: string;
      fields?: Record<string, string>;
      fileKey: string;
      filename: string;
      publicUrl?: string | null;
      expiresAt: string;
      maxBytes: number;
    };
  }

  async updateBotThread(
    threadId: string,
    payload: { senderId: string; archived?: boolean; locked?: boolean }
  ): Promise<Record<string, unknown>> {
    const res = await fetch(
      `${this.chatUrl}/internal/bot/threads/${encodeURIComponent(threadId)}`,
      {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed updating thread state');
    }
    const json = (await res.json()) as { thread?: Record<string, unknown> };
    return json.thread ?? {};
  }

  async listActiveVoiceUsers(): Promise<
    Array<{
      userId: string;
      spaceId: string;
      channelId: string;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }>
  > {
    const res = await fetch(`${this.voiceUrl}/internal/spaces/active-voice-users`, {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await parseErrorAndThrow(res, 'Failed fetching active voice users');
    }
    const json = (await res.json()) as {
      participants?: Array<{
        userId: string;
        spaceId: string;
        channelId: string;
        muted: boolean;
        deafened: boolean;
        joinedAt?: string;
      }>;
    };
    return Array.isArray(json.participants) ? json.participants : [];
  }
}

export const defaultPlatformBridge = new HttpPlatformBridge();
