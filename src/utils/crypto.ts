import crypto from 'node:crypto';

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateBotToken(): string {
  return `nb_bot_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateClientSecret(): string {
  return `nb_sec_${crypto.randomBytes(24).toString('base64url')}`;
}

export function generateOAuthCode(): string {
  return `nb_code_${crypto.randomBytes(24).toString('base64url')}`;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
