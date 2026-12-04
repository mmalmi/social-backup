import type { Event, EventTemplate } from 'nostr-tools/pure';
import { createUploadAuth } from 'nostr-tools/nipb7';
import type { NewProfile } from './types.ts';
import { accountFetch, download, putBlossom } from './media-files.ts';
import { publicMediaURL } from './media-refs.ts';

const MAX_BYTES = 8 * 1048576;

/** Instagram and Facebook picture links are signed and expire, so only a copy can stay in a profile. */
export function expiringImage(value: string) {
  try {
    return /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(new URL(value).hostname);
  } catch {
    return false;
  }
}

function imageType(bytes: Uint8Array) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
}

type Sign = (draft: EventTemplate) => Promise<Event>;

async function copyImage(value: string, sign: Sign, server: string, signal: AbortSignal, fetcher: typeof fetch) {
  if (!publicMediaURL(value)) throw Error('Unsupported image address.');
  const { bytes, hash } = await download(value, undefined, MAX_BYTES, (input, options) =>
    fetcher(input, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) }));
  signal.throwIfAborted();
  const mime = imageType(bytes);
  if (!mime) throw Error('Unsupported image.');
  const auth = await createUploadAuth(sign, hash, {
    servers: server,
    expiration: Math.floor(Date.now() / 1000) + 300,
  });
  signal.throwIfAborted();
  return putBlossom(server, hash, bytes, mime, auth, fetcher);
}

/**
 * The profile with its own copies of its picture and banner on a Blossom server, so they outlast
 * the account they came from. A failed copy keeps a lasting link and drops an expiring one.
 */
export async function withCopiedImages(profile: NewProfile, sign: Sign, server: string, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  signal.throwIfAborted();
  const next = { ...profile };
  const request = accountFetch(signal, fetcher);
  await Promise.all(
    (['picture', 'banner'] as const).map(async (field) => {
      const value = next[field];
      if (!value) return;
      try {
        next[field] = await copyImage(value, sign, server, signal, request);
      } catch {
        signal.throwIfAborted();
        if (expiringImage(value)) delete next[field];
      }
    }),
  );
  signal.throwIfAborted();
  return next;
}
