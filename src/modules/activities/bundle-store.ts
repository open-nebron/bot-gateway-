import path from 'node:path';
import { Readable } from 'node:stream';
import { unzipSync } from 'fflate';
import { GridFSBucket, type Db } from 'mongodb';
import { BadRequestError } from '../../utils/errors.js';

export const MAX_INLINE_HTML_BYTES = 512 * 1024; // 512 KB
export const MAX_ZIP_COMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_ZIP_EXTRACTED_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_ZIP_FILE_COUNT = 150;

const ALLOWED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp3',
  '.wav',
  '.ogg',
  '.webm',
  '.mp4',
  '.txt',
  '.wasm',
]);

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

export function getContentTypeForPath(filePath: string): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

export function sanitizeBundlePath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  const trimmed = raw.replace(/^\/+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  if (trimmed.startsWith('__MACOSX/')) return null;
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized.startsWith('..') || normalized.startsWith('/')) return null;
  return normalized;
}

export function injectSdkScript(html: string, sdkUrl: string): string {
  const tag = `<script src="${sdkUrl}"></script>`;
  if (html.includes('/sdk/nebron-activity.js') || html.includes('nebron-activity.js')) {
    return html;
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n  ${tag}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1>\n<head>${tag}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${tag}</head><body>${html}</body></html>`;
}

export function validateExternalUrl(rawUrl: string): { url: string; origin: string; domain: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestError('External URL must be a valid https:// URL', 'invalid_url');
  }
  if (parsed.protocol !== 'https:') {
    throw new BadRequestError('External self-hosted activities must use https://', 'https_required');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host)
  ) {
    throw new BadRequestError('External URL cannot target private or local addresses', 'invalid_host');
  }
  return {
    url: parsed.toString(),
    origin: parsed.origin,
    domain: parsed.hostname,
  };
}

export interface BundleFileEntry {
  path: string;
  data: Buffer;
  contentType: string;
}

export function extractAndValidateHtml(html: string, sdkUrl: string): BundleFileEntry[] {
  const raw = Buffer.from(html, 'utf8');
  if (raw.byteLength === 0) {
    throw new BadRequestError('HTML content cannot be empty', 'empty_bundle');
  }
  if (raw.byteLength > MAX_INLINE_HTML_BYTES) {
    throw new BadRequestError(
      `Inline HTML exceeds ${Math.round(MAX_INLINE_HTML_BYTES / 1024)} KB limit. Upload a ZIP bundle instead.`,
      'bundle_too_large'
    );
  }
  const injected = injectSdkScript(html, sdkUrl);
  return [
    {
      path: 'index.html',
      data: Buffer.from(injected, 'utf8'),
      contentType: 'text/html; charset=utf-8',
    },
  ];
}

export function extractAndValidateZip(zipBuffer: Buffer, sdkUrl: string): BundleFileEntry[] {
  if (zipBuffer.byteLength === 0) {
    throw new BadRequestError('ZIP file is empty', 'empty_bundle');
  }
  if (zipBuffer.byteLength > MAX_ZIP_COMPRESSED_BYTES) {
    throw new BadRequestError('ZIP bundle exceeds 10 MB compressed limit', 'bundle_too_large');
  }

  let extracted: Record<string, Uint8Array>;
  try {
    extracted = unzipSync(new Uint8Array(zipBuffer));
  } catch {
    throw new BadRequestError('Invalid or corrupted ZIP archive', 'invalid_zip');
  }

  const rawEntries: Array<{ path: string; bytes: Uint8Array }> = [];
  let totalSize = 0;

  for (const [rawName, bytes] of Object.entries(extracted)) {
    if (rawName.endsWith('/')) continue;
    const clean = sanitizeBundlePath(rawName);
    if (!clean) {
      if (rawName.startsWith('__MACOSX/')) continue;
      throw new BadRequestError(`Invalid file path in ZIP: ${rawName}`, 'unsafe_zip_path');
    }
    const ext = path.posix.extname(clean).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestError(
        `Unsupported file type "${ext || '(none)'}" in ZIP (${clean})`,
        'disallowed_file_type'
      );
    }
    totalSize += bytes.byteLength;
    if (totalSize > MAX_ZIP_EXTRACTED_BYTES) {
      throw new BadRequestError('ZIP extracted contents exceed 25 MB limit', 'bundle_too_large');
    }
    rawEntries.push({ path: clean, bytes });
    if (rawEntries.length > MAX_ZIP_FILE_COUNT) {
      throw new BadRequestError(`ZIP contains more than ${MAX_ZIP_FILE_COUNT} files`, 'too_many_files');
    }
  }

  if (rawEntries.length === 0) {
    throw new BadRequestError('ZIP archive contains no valid files', 'empty_bundle');
  }

  // Auto-strip a single wrapping root folder (e.g. my-game/index.html -> index.html)
  const hasRootIndex = rawEntries.some((e) => e.path.toLowerCase() === 'index.html');
  let stripPrefix = '';
  if (!hasRootIndex) {
    const topFolders = new Set(rawEntries.map((e) => e.path.split('/')[0]));
    if (topFolders.size === 1) {
      const only = Array.from(topFolders)[0]!;
      const hasNestedIndex = rawEntries.some((e) => e.path.toLowerCase() === `${only.toLowerCase()}/index.html`);
      if (hasNestedIndex) stripPrefix = `${only}/`;
    }
  }

  const files: BundleFileEntry[] = [];
  let foundIndex = false;

  for (const entry of rawEntries) {
    const finalPath = stripPrefix ? entry.path.slice(stripPrefix.length) : entry.path;
    if (!finalPath) continue;
    let buf = Buffer.from(entry.bytes);
    if (finalPath.toLowerCase() === 'index.html') {
      foundIndex = true;
      buf = Buffer.from(injectSdkScript(buf.toString('utf8'), sdkUrl), 'utf8');
    }
    files.push({
      path: finalPath,
      data: buf,
      contentType: getContentTypeForPath(finalPath),
    });
  }

  if (!foundIndex) {
    throw new BadRequestError('ZIP bundle must contain an index.html file at the root', 'missing_index_html');
  }

  return files;
}

export class ActivityBundleStore {
  private readonly bucket: GridFSBucket;

  constructor(private readonly db: Db) {
    this.bucket = new GridFSBucket(db, { bucketName: 'bot_activity_files' });
  }

  async deleteBundle(botId: string, slug: string): Promise<void> {
    const filesCol = this.db.collection('bot_activity_files.files');
    const docs = await filesCol
      .find({ 'metadata.botId': botId, 'metadata.slug': slug }, { projection: { _id: 1 } })
      .toArray();
    for (const d of docs) {
      await this.bucket.delete(d._id).catch(() => {});
    }
  }

  async replaceBundle(
    botId: string,
    slug: string,
    version: number,
    entries: BundleFileEntry[]
  ): Promise<{ fileCount: number; totalBytes: number }> {
    await this.deleteBundle(botId, slug);
    let totalBytes = 0;

    for (const entry of entries) {
      totalBytes += entry.data.byteLength;
      await new Promise<void>((resolve, reject) => {
        const uploadStream = this.bucket.openUploadStream(`${botId}/${slug}/${entry.path}`, {
          metadata: {
            botId,
            slug,
            version,
            filePath: entry.path,
            contentType: entry.contentType,
          },
        });
        uploadStream.once('finish', () => resolve());
        uploadStream.once('error', (err) => reject(err));
        Readable.from(entry.data).pipe(uploadStream);
      });
    }

    return { fileCount: entries.length, totalBytes };
  }

  async openFile(
    botId: string,
    slug: string,
    filePath: string
  ): Promise<{ contentType: string; size: number; stream: NodeJS.ReadableStream } | null> {
    const filesCol = this.db.collection('bot_activity_files.files');
    const clean = sanitizeBundlePath(filePath) ?? 'index.html';
    const doc = await filesCol.findOne({
      'metadata.botId': botId,
      'metadata.slug': slug,
      'metadata.filePath': clean,
    });
    if (!doc) return null;
    return {
      contentType: (doc.metadata?.contentType as string) || getContentTypeForPath(clean),
      size: Number(doc.length || 0),
      stream: this.bucket.openDownloadStream(doc._id),
    };
  }
}
