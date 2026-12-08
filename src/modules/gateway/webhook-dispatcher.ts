import crypto from 'node:crypto';
import type { GatewayEventName } from './protocol.js';

export type WebhookFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DeliverWebhookParams {
  botId: string;
  webhookUrl: string;
  webhookSecret?: string | null;
  event: GatewayEventName;
  data: Record<string, unknown>;
  fetchImpl?: WebhookFetch;
}

export async function deliverWebhookEvent(params: DeliverWebhookParams): Promise<boolean> {
  const body = JSON.stringify({
    op: 0,
    t: params.event,
    d: params.data,
    bot_id: params.botId,
    timestamp: new Date().toISOString(),
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Nebron-Bot-Gateway/1.0',
    'X-Nebron-Event': params.event,
    'X-Nebron-Bot-Id': params.botId,
  };

  if (params.webhookSecret) {
    const hmac = crypto
      .createHmac('sha256', params.webhookSecret)
      .update(body)
      .digest('hex');
    headers['X-Nebron-Signature-256'] = `sha256=${hmac}`;
  }

  const doFetch = params.fetchImpl ?? fetch;
  try {
    const res = await doFetch(params.webhookUrl, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (err: any) {
    console.warn(
      `[BotWebhook] Delivery failed for bot ${params.botId} (${params.event}): ${err?.message || 'network_error'}`
    );
    return false;
  }
}
