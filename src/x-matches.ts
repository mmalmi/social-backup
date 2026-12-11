import type { Event } from 'nostr-tools/pure';
import type { Archive, Capture, SocialCapture, SocialNetwork } from './types.ts';
import { mediaReferences } from './media-refs.ts';
import { xPermalink } from './x.ts';
import { facebookPermalink } from './facebook.ts';
import { instagramPermalink } from './instagram.ts';
import { captureNetwork } from './social.ts';
import { isMetaMedia } from './social-media.ts';

export const CROSSPOST_WINDOW_SECONDS = 86400;

type Platform = 'x' | SocialNetwork;
export type CrosspostCandidate = Capture | SocialCapture;

const wordOrSymbol = /(?:https?:\/\/|blossom:)[^\s]+|[@#]?[\p{L}\p{M}\p{N}]+(?:'[\p{L}]+)?|[^\s]/gu;
const trailingLinkPunctuation = /[.,!?;:\])}]+$/;
const attachmentPath =
  /\.(?:avif|gif|hei[cf]|jpe?g|png|svg|webp|m4a|mp3|oga|ogg|opus|wav|flac|mov|mp4|m4v|ogv|webm)$/i;
const blossomPath = /\/[0-9a-f]{64}(?:\.[a-z0-9]+)?$/i;

export function captureKey(post: CrosspostCandidate) {
  return ('source' in post ? post.source : 'x') + ':' + post.id;
}

function platform(post: CrosspostCandidate): Platform {
  return 'source' in post ? post.source : 'x';
}

function trimLink(token: string) {
  return token.replace(trailingLinkPunctuation, '');
}

function isAttachmentURL(token: string, knownMedia: Set<string>) {
  const clean = trimLink(token);
  if (/^blossom:/i.test(clean)) return true;
  if (knownMedia.has(token) || knownMedia.has(clean)) return true;
  if (isMetaMedia(clean)) return true;
  try {
    const url = new URL(clean);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (url.hostname === 'pbs.twimg.com' || url.hostname === 'video.twimg.com') return true;
    return blossomPath.test(url.pathname) || attachmentPath.test(url.pathname);
  } catch {
    return false;
  }
}

function normalizeLink(raw: string) {
  const clean = trimLink(raw);
  try {
    const url = new URL(clean);
    return url.pathname === '/' && !url.search && !url.hash ? url.origin : url.href;
  } catch {
    return clean;
  }
}

function tokens(text: string, knownMedia: Set<string>) {
  const matched = text.normalize('NFKC').replace(/[‘’]/g, "'").match(wordOrSymbol) ?? [];
  const result: string[] = [];
  for (const token of matched) {
    if (/^(?:https?:\/\/|blossom:)/i.test(token)) {
      if (isAttachmentURL(token, knownMedia)) continue;
      const link = normalizeLink(token);
      if (link) result.push(link);
    } else {
      result.push(token.toLowerCase());
    }
  }
  return result;
}

function words(tokens: string[]) {
  return tokens.filter((token) => !/^[.,!?“”"():;\-–—…]$/.test(token));
}

function important(tokens: string[]) {
  return tokens
    .filter(
      (token) =>
        /\p{N}|^https?:\/\/|^[@#]|n't$|^(?:no|not|never|without|cannot|can|can't|won't|must|mustn't|only)$/u.test(
          token,
        ) || /\p{Extended_Pictographic}|[<>=+%]/u.test(token),
    )
    .join(' ');
}

// Bounded word edits keep order significant. Very short captions require matching words.
export function textSimilarity(left: string[], right: string[]) {
  if (!left.length || !right.length) return 0;
  if (left.length === right.length && left.every((token, i) => token === right[i])) return 1;
  const a = words(left),
    b = words(right);
  if (!a.length || !b.length) return 0;
  if (a.length >= 2 && a.length === b.length && a.every((word, i) => word === b[i])) return 0.99;
  const min = Math.min(a.length, b.length),
    max = Math.max(a.length, b.length);
  if (min < 7 || max > 1000) return 0;
  const limit = Math.floor(min * 0.16);
  if (limit < 1 || Math.abs(a.length - b.length) > limit || important(a) !== important(b)) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = Array<number>(b.length + 1).fill(limit + 1);
    row[0] = i;
    for (let j = Math.max(1, i - limit); j <= Math.min(b.length, i + limit); j++) {
      row[j] = Math.min(
        previous[j] + 1,
        row[j - 1] + 1,
        previous[j - 1] + Number(a[i - 1] !== b[j - 1]),
      );
    }
    if (Math.min(...row) > limit) return 0;
    previous = row;
  }
  const edits = previous[b.length];
  return edits <= limit ? 1 - edits / max : 0;
}

function passages(content: string, knownMedia: Set<string>) {
  const full = tokens(content, knownMedia);
  const parts = full.length ? [full] : [];
  // A thread on X can be a single multi-paragraph Nostr note.
  for (const paragraph of content.split(/\n\s*\n/)) {
    if (paragraph === content) break;
    const part = tokens(paragraph, knownMedia);
    if (words(part).length >= 7) parts.push(part);
  }
  return parts;
}

function eventSourceTags(event: Event) {
  const urls: string[] = [];
  for (const [type, value] of event.tags) {
    if (typeof value !== 'string') continue;
    // On kind 1111 comments, `i` names the parent post; `r` always names this post's own source URL.
    if (type === 'r' || (type === 'i' && event.kind === 1)) urls.push(value);
  }
  return urls;
}

function isSameSource(event: Event, post: CrosspostCandidate) {
  const urls = eventSourceTags(event);
  if (!urls.length) return false;
  if (!('source' in post)) {
    const canonical = 'https://x.com/' + post.author + '/status/' + post.id;
    return urls.some((url) => xPermalink(url)?.url === canonical);
  }
  if (post.source === 'facebook') {
    return urls.some((url) => facebookPermalink(url, post.author) === post.id);
  }
  return urls.some((url) => instagramPermalink(url, post.author) === post.id);
}

function hasPlatformSource(event: Event, site: Platform) {
  const urls = eventSourceTags(event);
  if (!urls.length) return false;
  if (site === 'x') return urls.some((url) => !!xPermalink(url));
  if (site === 'facebook') {
    return urls.some(
      (url) =>
        captureNetwork(url) === 'facebook' &&
        (/\/posts\//i.test(url) || /[?&]story_fbid=/i.test(url)),
    );
  }
  return urls.some(
    (url) => captureNetwork(url) === 'instagram' && /\/(?:p|reel)\//i.test(url),
  );
}

function postMedia(post: CrosspostCandidate) {
  return new Set([
    ...(post.posters ?? []),
    ...(post.videos ?? []),
    ...('media' in post ? post.media ?? [] : []),
  ]);
}

interface Candidate {
  event: Event;
  passages: string[][];
}

function makeCandidate(event: Event): Candidate {
  const knownMedia = new Set(mediaReferences(event).map((ref) => ref.url));
  return {
    event,
    passages: event.kind === 1 ? passages(event.content, knownMedia) : [],
  };
}

export interface TimeWindow {
  since: number;
  until?: number;
  recent: boolean;
}

/**
 * Coalesced ±24h relay lookup windows for candidate posts.
 * Posts within 24h of `now` share one recent 48h window without an exact upper bound,
 * so relays do not learn exact post timestamps and very recent notes are included.
 * Older posts are snapped to UTC day boundaries and merged when overlapping.
 */
export function crosspostWindows(
  times: number[],
  now = Math.floor(Date.now() / 1000),
): TimeWindow[] {
  const ranges: TimeWindow[] = [];
  for (const time of times) {
    if (!Number.isSafeInteger(time) || time < 1) continue;
    if (time >= now - CROSSPOST_WINDOW_SECONDS) {
      ranges.push({ since: Math.max(0, now - 2 * CROSSPOST_WINDOW_SECONDS), recent: true });
    } else {
      const since = Math.max(0, time - CROSSPOST_WINDOW_SECONDS);
      const until = time + CROSSPOST_WINDOW_SECONDS;
      const snappedSince = since - (since % CROSSPOST_WINDOW_SECONDS);
      const snappedUntil =
        until - (until % CROSSPOST_WINDOW_SECONDS) + CROSSPOST_WINDOW_SECONDS;
      ranges.push({ since: snappedSince, until: snappedUntil, recent: false });
    }
  }
  ranges.sort((a, b) => a.since - b.since);
  const merged: TimeWindow[] = [];
  for (const range of ranges) {
    const prev = merged.at(-1);
    if (!prev) {
      merged.push({ ...range });
      continue;
    }
    const prevEnd = prev.until ?? Infinity;
    if (range.since <= prevEnd) {
      if (range.until === undefined || prev.until === undefined) {
        delete prev.until;
        prev.recent = true;
      } else {
        prev.until = Math.max(prev.until, range.until);
      }
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export interface CrosspostOptions {
  /** Keys (`x:<id>`, `facebook:<id>`, `instagram:<id>`) allowed to match by text similarity. Defaults to all posts. */
  textEligible?: Set<string>;
  /** Extra verified own events (such as freshly read relay events) to consider alongside the local archive. */
  extraEvents?: Event[];
}

export async function findCrossposts(
  db: Archive,
  owner: string,
  posts: CrosspostCandidate[],
  options: CrosspostOptions = {},
) {
  const held = new Set(await db.getAllKeys('heldEvents'));
  const buckets = new Map<number, Candidate[]>();
  const extras = (options.extraEvents ?? [])
    .filter(
      (event) =>
        event.pubkey === owner &&
        (event.kind === 1 || event.kind === 1111) &&
        !held.has(event.id),
    )
    .map(makeCandidate);
  const matches = new Map<string, string>();

  async function dayCandidates(dayStart: number) {
    if (dayStart < 0) return [];
    let cached = buckets.get(dayStart);
    if (!cached) {
      const range = IDBKeyRange.bound(dayStart, dayStart + CROSSPOST_WINDOW_SECONDS, false, true);
      const events = await db.getAllFromIndex('events', 'created_at', range);
      cached = events
        .filter(
          (event) =>
            event.pubkey === owner &&
            (event.kind === 1 || event.kind === 1111) &&
            !held.has(event.id),
        )
        .map(makeCandidate);
      buckets.set(dayStart, cached);
    }
    return cached;
  }

  for (const post of posts) {
    const key = captureKey(post);
    const site = platform(post);
    const allowText = !options.textEligible || options.textEligible.has(key);
    const day = post.time - (post.time % CROSSPOST_WINDOW_SECONDS);
    const nearby = new Map<string, Candidate>();
    for (const bucket of [day - CROSSPOST_WINDOW_SECONDS, day, day + CROSSPOST_WINDOW_SECONDS]) {
      for (const candidate of await dayCandidates(bucket)) nearby.set(candidate.event.id, candidate);
    }
    for (const candidate of extras) nearby.set(candidate.event.id, candidate);

    const capture = allowText ? tokens(post.text, postMedia(post)) : [];
    let best = 0,
      nearest = Infinity;
    for (const candidate of nearby.values()) {
      const distance = Math.abs(candidate.event.created_at - post.time);
      if (isSameSource(candidate.event, post)) {
        if (best < Infinity || distance < nearest) {
          best = Infinity;
          nearest = distance;
          matches.set(key, candidate.event.id);
        }
        continue;
      }
      if (
        !allowText ||
        best === Infinity ||
        candidate.event.kind !== 1 ||
        distance >= CROSSPOST_WINDOW_SECONDS ||
        hasPlatformSource(candidate.event, site)
      )
        continue;
      for (const part of candidate.passages) {
        const score = textSimilarity(capture, part);
        if (score > best || (score > 0 && score === best && distance < nearest)) {
          best = score;
          nearest = distance;
          matches.set(key, candidate.event.id);
        }
      }
    }
  }
  return matches;
}
