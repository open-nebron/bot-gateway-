import { SignJWT } from 'jose';
import { env } from '../../config/env.js';

export interface BotLiveKitTokenResult {
  token: string;
  livekitUrl: string;
  roomName: string;
}

export async function mintBotLiveKitToken(params: {
  botId: string;
  botName: string;
  avatarUrl?: string | null;
  channelId: string;
  spaceId?: string | null;
  canSpeak: boolean;
  canListen?: boolean;
}): Promise<BotLiveKitTokenResult> {
  // Match voice-service's getSpaceRoomName(spaceId, channelId) so bots join the
  // same LiveKit room as human participants in the Space voice channel.
  const roomName = params.spaceId
    ? `space_${params.spaceId}_channel_${params.channelId}`
    : `space-voice-${params.channelId}`;
  const identity = `bot:${params.botId}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const secretKey = new TextEncoder().encode(env.LIVEKIT_API_SECRET);

  const token = await new SignJWT({
    name: params.botName,
    metadata: JSON.stringify({
      isBot: true,
      botId: params.botId,
      avatarUrl: params.avatarUrl ?? null,
    }),
    video: {
      roomJoin: true,
      room: roomName,
      canPublish: params.canSpeak,
      canSubscribe: params.canListen ?? true,
      canPublishData: params.canSpeak,
    },
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(env.LIVEKIT_API_KEY)
    .setSubject(identity)
    .setJti(identity)
    .setNotBefore(nowSec)
    .setExpirationTime(nowSec + env.LIVEKIT_TOKEN_TTL_SECONDS)
    .sign(secretKey);

  return {
    token,
    livekitUrl: env.LIVEKIT_PUBLIC_URL,
    roomName,
  };
}
