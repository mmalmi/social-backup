import { blossomHash, publicMediaURL } from './media-refs.ts';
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
    const publicUrls = publicServers.map(server => file?.postUrls?.[server])
      .filter((url): url is string => !!url && publicCopyURL(url) && !!blossomHash(new URL(url)));
    const [url = video && !publicServers.length ? source : undefined, ...mirrors] = [...new Set(publicUrls)];
    if (!url) return;
    urls.set(source, url);
    const publishedHash = blossomHash(new URL(url)) ?? hash;
    const matchingMirrors = mirrors.filter(mirror => blossomHash(new URL(mirror)) === publishedHash);
    const metadata = [
      'imeta',
      'url ' + url,
      'x ' + publishedHash,
      ...(video && file ? ['m ' + file.mime] : []),
      ...matchingMirrors.map((mirror) => 'fallback ' + mirror),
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
    await db.put('xMedia', previous?.hash === file.sha256 ? previous : { hash: file.sha256, server }, source);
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
