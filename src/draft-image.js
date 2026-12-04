import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const draftImageDir = process.env.DRAFT_IMAGE_DIR || '/data/draft-images';

export async function draftImageUrl(value, config) {
  const url = new URL(String(value).trim());
  if (!/\.webp$/i.test(url.pathname) && url.searchParams.get('format') !== 'webp') return url.href;
  if (url.protocol !== 'https:' || url.hostname !== 'cdn.shopify.com') throw new Error('Unsupported WebP source: expected Shopify CDN');
  const base = process.env.DRAFT_IMAGE_BASE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : config.printfulWebhookBaseUrl);
  if (!base || new URL(base).protocol !== 'https:') throw new Error('Set DRAFT_IMAGE_BASE_URL to the public HTTPS bridge URL');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Draft image download failed: ${response.status}`);
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 20 * 1024 * 1024) throw new Error('Draft image exceeds 20 MB');
    chunks.push(chunk);
  }
  const { default: sharp } = await import('sharp');
  const png = await sharp(Buffer.concat(chunks), { limitInputPixels: 40000000 }).png().toBuffer();
  const name = `${createHash('sha256').update(png).digest('hex')}.png`;
  await mkdir(draftImageDir, { recursive: true });
  await writeFile(path.join(draftImageDir, name), png);
  return `${base.replace(/\/+$/, '')}/draft-images/${name}`;
}
