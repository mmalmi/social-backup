import { blossomHash, publicMediaURL } from './media-refs.ts';
import { getExtension } from 'nostr-tools/nipb7';
import { applyQuotes, type QuoteLink } from './quotes.ts';
import { finalizeEvent, type Event } from 'nostr-tools/pure';
import type { Archive, Capture, Entry, SocialCapture } from './types.ts';
import { socialTemplate } from './social.ts';
import { isMetaMedia } from './social-media.ts';
import { errorMessage } from './types.ts';
import { xTemplate } from './model.ts';
import { accountFetch, download, openMediaBlocks, storeDownloadedFile } from './media-files.ts';

// Only images on X's own CDN are discovered from bare links in a post.
const linkPattern = /https?:\/\/[^\s<>"`]+/gi;
const trimLink = (token: string) => token.replace(/[.,!?;:\])}]+$/, '');
function isXImage(link: string) {
  try {
    const url = new URL(link);
    return url.host === 'pbs.twimg.com' && !url.username && !url.password;
  } catch {
    return false;
  }
}
export function publicCopyURL(value: string) {
  return publicMediaURL(value) && !isXImage(value) && new URL(value).hostname !== 'video.twimg.com' && !isMetaMedia(value);
}

function postMediaExtension(mime: string | undefined, source: string) {
  const extension = getExtension(mime ?? '');
  if (extension) return extension;
  const original = new URL(source);
  const format = mime?.startsWith('image/') ? mime.slice(6) :
    original.searchParams.get('format') ?? original.pathname.match(/\.([a-z0-9]+)$/i)?.[1] ?? '';
  return /^(avif|bmp|gif|heic|heif|jpe?g|png|tiff?|webp|mp4|mov|ogv|webm)$/i.test(format)
    ? '.' + format.toLowerCase() : '.bin';
}

export function xImageURLs(text: string) {
  return [
    ...new Set(
      Array.from(text.matchAll(linkPattern), (match) => trimLink(match[0])).filter(isXImage),
    ),
  ];
}

export async function readyCaptureEntry(
  db: Archive,
  post: Capture | SocialCapture,
  servers: string[],
  secret: Uint8Array,
  links: Map<string, QuoteLink>,
  owner: string,
  parent?: Event,
): Promise<Entry | undefined> {
  const social = 'source' in post;
  const key = (social ? post.source : 'x') + ':' + post.id;
  const event = social ? socialTemplate(post) : xTemplate(post, post.author, parent);
  const urls = new Map<string, string>();
  const publicServers = servers.filter(publicMediaURL);
  const videos = new Set(post.videos);
  for (const source of new Set([...(social ? [] : xImageURLs(post.text)), ...videos])) {
    const video = videos.has(source);
    const ref = video ? await db.get('mediaRefs', [key, source]) : undefined;
    if (video && ref?.status === 'unavailable' && !ref.retryAt) continue;
    const saved = video ? undefined : await db.get('xMedia', source);
    const hash = ref?.sha256 ?? saved?.hash;
    if (!hash) return;
    const file = await db.get('mediaFiles', hash);
    const publicUrls = publicServers.flatMap(server => {
      const receipt = file?.copyUrls?.[server] ?? (saved?.server === server ? saved.url : undefined);
      if (!receipt || !publicCopyURL(receipt)) return [];
      const url = new URL(receipt);
      if (blossomHash(url) !== hash) return [];
      if (!url.pathname.toLowerCase().endsWith('/' + hash)) return [receipt];
      // BUD-01 guarantees /<hash>.<ext> on the Blossom server. A receipt's CDN may use opaque paths.
      if (!publicCopyURL(server)) return [];
      return [new URL('/' + hash + postMediaExtension(file?.mime, source), server).href];
    });
    const [url = video && !publicServers.length ? source : undefined, ...mirrors] = [...new Set(publicUrls)];
    if (!url) return;
    urls.set(source, url);
    const metadata = [
      'imeta',
      'url ' + url,
      'x ' + hash,
      ...(video && file ? ['m ' + file.mime] : []),
      ...mirrors.map((mirror) => 'fallback ' + mirror),
    ];
    const index = event.tags.findIndex(tag => tag[0] === 'imeta' && tag[1] === 'url ' + source);
    if (index >= 0) event.tags[index] = metadata;
    else event.tags.push(metadata);
  }
  if (urls.size) {
    event.content = event.content.replace(linkPattern, (token) => {
      const link = urls.has(token) ? token : trimLink(token);
      return urls.has(link) ? urls.get(link)! + token.slice(link.length) : token;
    });
  }
  return {
    event: finalizeEvent(applyQuotes(event, links, owner), secret),
    source: key,
    posters: post.posters?.map((url) => urls.get(url) ?? url),
  };
}

export async function cacheXImage(
  db: Archive,
  source: string,
  server: string,
  maxMiB: number,
  signal: AbortSignal,
) {
  const previous = await db.get('xMedia', source);
  if (previous?.hash && (await db.getKey('mediaFiles', previous.hash))) return previous.hash;
  if (previous?.retryAt && previous.retryAt > Date.now()) return;
  const blocks = openMediaBlocks(db);
  try {
    const url = new URL(source);
    url.protocol = 'https:';
    const result = await download(url.href, undefined, maxMiB * 1048576, accountFetch(signal));
    signal.throwIfAborted();
    if (!result.mime?.startsWith('image/'))
      throw Error('The X image source did not return an image.');
    const file = await storeDownloadedFile(db, blocks, result);
    await db.put('xMedia', { hash: file.sha256, server }, source);
    return file.sha256;
  } catch (error) {
    signal.throwIfAborted();
    await db.put(
      'xMedia',
      { server, retryAt: Date.now() + 300000, error: errorMessage(error) },
      source,
    );
  } finally {
    blocks.close();
  }
}
