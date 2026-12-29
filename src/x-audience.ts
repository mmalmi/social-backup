import { xPermalink } from './x.ts';
import { postLinks, trimLink } from './post-links.ts';
import type { Capture } from './types.ts';

const GUEST_ACTIVATE_URL = 'https://api.x.com/1.1/guest/activate.json';
const X_GRAPHQL_BASE = 'https://api.x.com/graphql/';
const OEMBED_URL = 'https://publish.x.com/oembed';
const GUEST_TOKEN_TTL_MS = 15 * 60 * 1000;
const GRAPHQL_BACKOFF_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_DISCOVERY_CHUNKS = 40;
const ANON_REQUEST: RequestInit = {
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  cache: 'no-store',
};

type OpName = 'TweetResultByRestId' | 'TweetDetail' | 'UserByScreenName';
const WANTED_OPS = new Set<OpName>(['TweetResultByRestId', 'TweetDetail', 'UserByScreenName']);

interface RelayOp {
  id: string;
  providedVariables: string[];
}
interface XWebShell {
  version: string;
  bearer: string;
  entryUrl?: string;
  routeChunks: string[];
}
interface XWebState {
  version?: string;
  bearer?: string;
  guestToken?: string;
  guestTokenAt: number;
  guestTokenPending?: Promise<string | undefined>;
  graphqlRetryAt: number;
  ops: Map<OpName, RelayOp>;
  opPending: Map<OpName, Promise<RelayOp | undefined>>;
  scanned: Map<string, Promise<void>>;
  entryImports?: string[];
  entryImportsPending?: Promise<string[]>;
}
const xWebStates = new WeakMap<typeof fetch, XWebState>();

function xWebState(cacheKey: typeof fetch): XWebState {
  let state = xWebStates.get(cacheKey);
  if (!state) {
    state = { guestTokenAt: 0, graphqlRetryAt: 0, ops: new Map(), opPending: new Map(), scanned: new Map() };
    xWebStates.set(cacheKey, state);
  }
  return state;
}

function invalidateXWeb(state: XWebState) {
  state.version = undefined;
  state.ops.clear();
  state.opPending.clear();
  state.scanned.clear();
  state.entryImports = undefined;
  state.entryImportsPending = undefined;
}

function syncShell(state: XWebState, shell: XWebShell) {
  if (state.version !== shell.version) {
    invalidateXWeb(state);
    state.version = shell.version;
  }
  state.bearer = shell.bearer;
}

function decode(value: string) {
  const symbols: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (entity, name: string) => {
    if (name in symbols) return symbols[name];
    if (!name.startsWith('#')) return entity;
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}
function tweetRecord(html: string) {
  const data = /"\{\\"data\\":\{\\"tweet_result_by_rest_id\\":(?:[^"\\]|\\.)*"/.exec(html)?.[0];
  if (!data) return;
  return JSON.parse(JSON.parse(data))?.data?.tweet_result_by_rest_id?.result;
}

function extractedPost(record: ReturnType<typeof tweetRecord>, author: string, id: string): Capture | undefined {
  const user = record?.core?.user_results?.result;
  if (
    record?.__typename !== 'Tweet' ||
    String(record.rest_id) !== id ||
    user?.core?.screen_name?.toLowerCase() !== author ||
    user?.privacy?.protected === true ||
    record.trusted_friends_info_result ||
    record.exclusive_tweet_results ||
    record.legacy?.retweeted_status_result
  )
    return;
  const details = record.details;
  const parentId = record.reply_to_results?.rest_id ?? record.legacy?.in_reply_to_status_id_str;
  const parentAuthor = record.reply_to_user_results?.result?.core?.screen_name ?? record.legacy?.in_reply_to_screen_name;
  let replyTo: Capture['replyTo'];
  if (record.reply_to_results || record.reply_to_user_results || parentId || parentAuthor) {
    if (typeof parentId !== 'string' || !/^\d{1,20}$/.test(parentId) || parentId === id ||
        typeof parentAuthor !== 'string' || !/^[a-z0-9_]{1,15}$/i.test(parentAuthor)) return;
    replyTo = { author: parentAuthor.toLowerCase(), id: parentId };
  }
  const timeMs = Number(details?.created_at_ms);
  if (
    !Number.isSafeInteger(timeMs) ||
    timeMs <= 0 ||
    timeMs > Date.now() + 300000 ||
    typeof details?.full_text !== 'string' ||
    !Array.isArray(record.media_entities2)
  )
    return;
  const extended = record.note_tweet?.note_tweet_results?.result;
  if (record.note_tweet && typeof extended?.text !== 'string') return;
  const range = details.display_text_range;
  let text =
    extended?.text ??
    (Array.isArray(range)
      ? [...details.full_text].slice(range[0], range[1]).join('')
      : details.full_text);
  const links = extended?.entity_set?.urls ?? record.url_entities ?? [];
  for (const item of links) {
    if (typeof item.url === 'string' && typeof item.expanded_url === 'string')
      text = text.split(item.url).join(item.expanded_url);
  }
  let caption = decode(text).trim();
  const parts: string[] = [];
  const posters: string[] = [];
  const videos: string[] = [];
  for (const item of record.media_entities2) {
    if (
      typeof item.expanded_url !== 'string' ||
      xPermalink(item.expanded_url.split(/\/(?:photo|video)\//)[0])?.url !==
        'https://x.com/' + author + '/status/' + id
    )
      return;
    const video = item.video_info?.variants
      ?.filter(
        (v: { url?: string }) =>
          typeof v.url === 'string' &&
          /^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:[?#]|$)/i.test(v.url),
      )
      .sort(
        (a: { bitrate?: number }, b: { bitrate?: number }) => (b.bitrate ?? 0) - (a.bitrate ?? 0),
      )[0]?.url;
    const asset = video ?? item.media_url_https;
    if (typeof asset !== 'string' || !/^https:\/\/(?:pbs|video)\.twimg\.com\//.test(asset)) return;
    if (!video && item.type !== 'photo') posters.push(asset);
    if (video) videos.push(video);
    parts.push(asset);
  }
  const child = record.quoted_tweet_results?.result;
  const childName = child?.core?.user_results?.result?.core?.screen_name;
  const permalink = record.legacy?.quoted_status_permalink;
  const quote = xPermalink(
    permalink?.expanded ??
      (childName && child?.rest_id
        ? 'https://x.com/' + childName + '/status/' + child.rest_id
        : ''),
  );
  if ((record.quoted_tweet_results || permalink) && !quote) return;
  if (quote && quote.id !== id) {
    // The card may repeat a link in the caption, or supply its only expansion.
    let linked = false;
    caption = caption.replace(postLinks, token => {
      const link = trimLink(token);
      if (link === permalink?.url && /^https:\/\/t\.co\/[a-z0-9]+$/i.test(link)) {
        linked = true;
        return quote.url + token.slice(link.length);
      }
      if (xPermalink(link)?.url === quote.url) linked = true;
      return token;
    });
    if (!linked) parts.push(quote.url);
  }
  if (caption) parts.unshift(caption);
  if (!parts.length) return;
  return {
    id,
    author,
    time: Math.floor(timeMs / 1000),
    ...(timeMs % 1000 ? { timeMs } : {}),
    text: parts.join('\n\n'),
    visibility: 'public',
    ...(replyTo && { replyTo }),
    ...(posters.length ? { posters } : {}),
    ...(videos.length ? { videos } : {}),
  };
}

export interface PublicProfile {
  name: string;
  about?: string;
  picture?: string;
  banner?: string;
  website?: string;
}

const webAddress = (value: unknown) => {
  try {
    const url = new URL(String(value));
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 300) return url.href;
  } catch { /* Not a web address. */ }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function publicProfileFromUser(user: any, handle: string): PublicProfile | undefined {
  // The page also embeds partial results for the same account; the full one has its avatar.
  if (user?.__typename !== 'User' || user.core?.screen_name?.toLowerCase() !== handle ||
      typeof user.core.name !== 'string' || !user.avatar) return;
  const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  let about = text(user.profile_bio?.description, 1000);
  for (const link of user.profile_bio?.entities?.description?.urls ?? [])
    if (typeof link?.url === 'string' && typeof link.expanded_url === 'string')
      about = about.split(link.url).join(link.expanded_url);
  const avatar = text(user.avatar.image_url, 300), banner = text(user.banner?.image_url, 300);
  const website = webAddress(user.profile_bio?.entities?.url?.urls?.[0]?.expanded_url);
  return {
    name: text(user.core.name, 100),
    ...(about ? { about } : {}),
    // X's default avatar lives elsewhere, so it is left out.
    ...(/^https:\/\/pbs\.twimg\.com\/profile_images\/[\w/.-]+$/.test(avatar)
      ? { picture: avatar.replace(/_normal(\.\w+)$/, '_400x400$1') } : {}),
    ...(/^https:\/\/pbs\.twimg\.com\/profile_banners\/\d+\/\d+$/.test(banner) ? { banner: banner + '/1500x500' } : {}),
    ...(website ? { website } : {}),
  };
}

/** Name, bio, avatar, banner and website from the profile result embedded in X's signed-out profile page. */
export function publicXProfile(html: string, handle: string): PublicProfile | undefined {
  for (const [literal] of html.matchAll(/"\{\\"data\\":\{\\"user_result_by_screen_name\\":(?:[^"\\]|\\.)*"/g)) {
    let user;
    try {
      user = JSON.parse(JSON.parse(literal))?.data?.user_result_by_screen_name?.result;
    } catch {
      continue;
    }
    const profile = publicProfileFromUser(user, handle);
    if (profile) return profile;
  }
}

function allowedXWebAsset(value: unknown, base?: string): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value, base);
    if (
      url.protocol === 'https:' &&
      url.hostname === 'abs.twimg.com' &&
      url.pathname.startsWith('/x-web/') &&
      url.pathname.endsWith('.js') &&
      !url.username && !url.password && !url.port && !url.search && !url.hash
    ) return url.href;
  } catch { /* Not a valid x-web asset URL. */ }
}

function balancedBraces(source: string, openIndex: number, maxLen = 65536): string | undefined {
  if (source[openIndex] !== '{') return;
  const limit = Math.min(source.length, openIndex + maxLen);
  let depth = 0, quote = '';
  for (let i = openIndex; i < limit; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return source.slice(openIndex, i + 1);
  }
}

function parseXWebShell(html: string): XWebShell | undefined {
  const bearer = /["']Authorization["']\s*:\s*["'](Bearer [A-Za-z0-9%._~+/=-]{40,300})["']/.exec(html)?.[1];
  if (!bearer) return;
  const entryMatch = /https:\/\/abs\.twimg\.com\/x-web\/[A-Za-z0-9_./-]*entry-client-logged-out[A-Za-z0-9_./-]*\.js/.exec(html)?.[0];
  const entryUrl = allowedXWebAsset(entryMatch);
  let version = entryUrl ?? '';
  const routeChunks: string[] = [];
  const marker = 'window.__INITIAL_DATA__=';
  const start = html.indexOf(marker);
  if (start >= 0) {
    const raw = balancedBraces(html, start + marker.length, 262144);
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (typeof data?.appMetadata?.appVersion === 'string' && data.appMetadata.appVersion)
          version = data.appMetadata.appVersion;
        if (Array.isArray(data?.routeChunkHrefs)) {
          for (const href of data.routeChunkHrefs) {
            const valid = allowedXWebAsset(href);
            if (valid) routeChunks.push(valid);
          }
        }
      } catch { /* Ignore malformed shell metadata. */ }
    }
  }
  if (!entryUrl && !routeChunks.length) return;
  return { version, bearer, entryUrl, routeChunks: [...new Set(routeChunks)] };
}

function readTopLevelProps(block: string): Map<string, string> {
  const props = new Map<string, string>();
  let i = 1;
  const end = block.length - 1;
  const skipSpaces = () => { while (i < end && /\s/.test(block[i])) i++; };
  while (i < end) {
    skipSpaces();
    if (block[i] === ',') { i++; continue; }
    let key = '';
    if (block[i] === '"' || block[i] === "'" || block[i] === '`') {
      const q = block[i++];
      const keyStart = i;
      while (i < end && block[i] !== q) { if (block[i] === '\\') i++; i++; }
      key = block.slice(keyStart, i);
      if (i < end) i++;
    } else {
      const keyStart = i;
      while (i < end && /[A-Za-z0-9_$]/.test(block[i])) i++;
      key = block.slice(keyStart, i);
    }
    skipSpaces();
    if (!key || block[i] !== ':') break;
    i++;
    skipSpaces();
    const valStart = i;
    let depth = 0, quote = '';
    while (i < end) {
      const ch = block[i];
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = '';
        i++; continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === '{' || ch === '[' || ch === '(') { depth++; i++; continue; }
      if (ch === '}' || ch === ']' || ch === ')') { depth--; i++; continue; }
      if (ch === ',' && depth === 0) break;
      i++;
    }
    props.set(key, block.slice(valStart, i).trim());
    if (block[i] === ',') i++;
  }
  return props;
}

function unquoteLiteral(raw: string | undefined): string | undefined {
  if (!raw || raw.length < 2) return;
  const q = raw[0];
  if ((q !== '"' && q !== "'" && q !== '`') || raw[raw.length - 1] !== q) return;
  const inner = raw.slice(1, -1);
  if (q === '`' && /[\\`$]/.test(inner)) return;
  return inner;
}

function extractRelayOps(source: string): Map<OpName, RelayOp> {
  const found = new Map<OpName, RelayOp>();
  for (const match of source.matchAll(/\bparams\s*:\s*\{/g)) {
    const brace = match.index! + match[0].length - 1;
    const block = balancedBraces(source, brace, 16384);
    if (!block) continue;
    const props = readTopLevelProps(block);
    const name = unquoteLiteral(props.get('name')) as OpName | undefined;
    if (!name || !WANTED_OPS.has(name)) continue;
    const kind = unquoteLiteral(props.get('operationKind'));
    if (kind && kind !== 'query') continue;
    const id = unquoteLiteral(props.get('id'));
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) continue;
    const pvBlock = props.get('providedVariables');
    const providedVariables = pvBlock?.startsWith('{') && pvBlock.endsWith('}')
      ? [...readTopLevelProps(pvBlock).keys()]
      : [];
    found.set(name, { id, providedVariables });
  }
  return found;
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.ok || !response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) return '';
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function extractChunkImports(entryText: string, entryUrl: string): string[] {
  const urls = new Set<string>();
  const add = (raw: string) => {
    const valid = allowedXWebAsset(raw, entryUrl);
    if (valid && valid !== entryUrl) urls.add(valid);
  };
  for (const match of entryText.matchAll(/\b(?:from|import)\s*\(?\s*["'`]((?:\.\.?\/|\/|https:\/\/abs\.twimg\.com\/x-web\/)[^"'`]+\.js)["'`]/g)) {
    add(match[1]);
  }
  for (const match of entryText.matchAll(/["'`](assets\/[A-Za-z0-9_.-]+\.js)["'`]/g)) {
    add('./' + match[1]);
  }
  // Prioritize non-vendor startup bundles where UserByScreenName lives, and scan large vendor chunks last.
  const rank = (url: string) => {
    const file = url.split('/').pop() ?? '';
    if (file.startsWith('startup-vendor-')) return 2;
    if (file.startsWith('startup-')) return 0;
    return 1;
  };
  return [...urls].sort((a, b) => rank(a) - rank(b));
}

async function readEntryImports(state: XWebState, entryUrl: string | undefined, fetcher: typeof fetch): Promise<string[]> {
  if (!entryUrl) return [];
  if (state.entryImports) return state.entryImports;
  if (!state.entryImportsPending) {
    const version = state.version;
    const work = (async () => {
      const response = await fetcher(entryUrl, { ...ANON_REQUEST, signal: AbortSignal.timeout(10000) });
      const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
      if (!text || state.version !== version) return [];
      for (const [name, op] of extractRelayOps(text)) state.ops.set(name, op);
      const imports = extractChunkImports(text, entryUrl);
      state.entryImports = imports;
      return imports;
    })();
    state.entryImportsPending = work;
    work.finally(() => {
      if (state.entryImportsPending === work) state.entryImportsPending = undefined;
    }).catch(() => {});
  }
  return state.entryImportsPending;
}

async function ensureOp(
  state: XWebState,
  shell: XWebShell,
  target: OpName,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<RelayOp | undefined> {
  const cached = state.ops.get(target);
  if (cached) return cached;
  let pending = state.opPending.get(target);
  if (!pending) {
    const version = state.version;
    const work = (async () => {
      let fetchedCount = 0;
      const scanChunk = (url: string): Promise<void> => {
        const existing = state.scanned.get(url);
        if (existing) return existing;
        fetchedCount++;
        let job!: Promise<void>;
        job = (async () => {
          try {
            const response = await fetcher(url, { ...ANON_REQUEST, signal: AbortSignal.timeout(10000) });
            const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
            if (!text) {
              if (state.scanned.get(url) === job) state.scanned.delete(url);
              return;
            }
            if (state.version !== version) return;
            for (const [name, op] of extractRelayOps(text)) state.ops.set(name, op);
          } catch (error) {
            if (state.scanned.get(url) === job) state.scanned.delete(url);
            throw error;
          }
        })();
        state.scanned.set(url, job);
        return job;
      };
      const scanList = async (chunks: string[]) => {
        // First wait on any chunks from this list already being scanned by a sibling call.
        const inFlight = chunks.map(url => state.scanned.get(url)).filter((p): p is Promise<void> => !!p);
        if (inFlight.length) {
          await Promise.all(inFlight);
          if (state.ops.has(target) || state.version !== version) return;
        }
        const todo = chunks.filter(url => !state.scanned.has(url));
        for (let i = 0; i < todo.length && !state.ops.has(target) && fetchedCount < MAX_DISCOVERY_CHUNKS; i += 4) {
          if (state.version !== version) return;
          const batch = todo.slice(i, Math.min(todo.length, i + 4, i + MAX_DISCOVERY_CHUNKS - fetchedCount));
          await Promise.all(batch.map(scanChunk));
        }
      };
      if (target === 'UserByScreenName') {
        const imports = await readEntryImports(state, shell.entryUrl, fetcher);
        if (!state.ops.has(target)) await scanList(imports);
        if (!state.ops.has(target)) await scanList(shell.routeChunks);
      } else {
        await scanList(shell.routeChunks);
        if (!state.ops.has(target)) {
          const imports = await readEntryImports(state, shell.entryUrl, fetcher);
          if (!state.ops.has(target)) await scanList(imports);
        }
      }
      return state.ops.get(target);
    })();
    pending = work;
    state.opPending.set(target, work);
    work.finally(() => {
      if (state.opPending.get(target) === work) state.opPending.delete(target);
    }).catch(() => {});
  }
  return raceSignal(pending, signal);
}

async function ensureGuestToken(
  state: XWebState,
  bearer: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (state.guestToken && Date.now() - state.guestTokenAt < GUEST_TOKEN_TTL_MS) {
    return state.guestToken;
  }
  if (!state.guestTokenPending) {
    const work = (async () => {
      const response = await fetcher(GUEST_ACTIVATE_URL, {
        ...ANON_REQUEST,
        method: 'POST',
        headers: { Authorization: bearer },
        signal: AbortSignal.timeout(8000),
      });
      const text = await readBoundedText(response, 65536);
      if (!text) return;
      try {
        const token = JSON.parse(text)?.guest_token;
        if (typeof token === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(token)) {
          state.guestToken = token;
          state.guestTokenAt = Date.now();
          return token;
        }
      } catch { /* Malformed guest activation response. */ }
    })();
    state.guestTokenPending = work;
    work.finally(() => {
      if (state.guestTokenPending === work) state.guestTokenPending = undefined;
    }).catch(() => {});
  }
  return raceSignal(state.guestTokenPending, signal);
}

type GraphQLOutcome = { ok: true; data: Record<string, unknown> } | { ok: false; stale?: boolean };

async function queryXGraphQL(
  state: XWebState,
  opName: OpName,
  variables: Record<string, unknown>,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<GraphQLOutcome> {
  const op = state.ops.get(opName);
  const bearer = state.bearer;
  if (!op || !bearer) return { ok: false, stale: true };
  const payload: Record<string, unknown> = { ...variables };
  for (const key of op.providedVariables) payload[key] = false;
  const endpoint = X_GRAPHQL_BASE + op.id + '/' + opName + '?variables=' + encodeURIComponent(JSON.stringify(payload));
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await ensureGuestToken(state, bearer, fetcher, signal);
    if (!token) return { ok: false, stale: true };
    const response = await fetcher(endpoint, {
      ...ANON_REQUEST,
      headers: {
        Authorization: bearer,
        'x-guest-token': token,
        Accept: 'application/json',
      },
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      if (state.guestToken === token) state.guestToken = undefined;
      if (attempt === 0) continue;
      return { ok: false, stale: true };
    }
    if (response.status === 400 || response.status === 404 || response.status === 422) {
      return { ok: false, stale: true };
    }
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    if (!text) return { ok: false };
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object') {
        return { ok: true, data: parsed.data as Record<string, unknown> };
      }
      if (
        Array.isArray(parsed?.errors) &&
        parsed.errors.some((error: { code?: unknown; extensions?: { code?: unknown } }) =>
          error?.code === 'GRAPHQL_VALIDATION_FAILED' || error?.extensions?.code === 'GRAPHQL_VALIDATION_FAILED')
      ) {
        return { ok: false, stale: true };
      }
    } catch { /* Malformed GraphQL JSON. */ }
    return { ok: false };
  }
  return { ok: false };
}

export async function readPublicXProfile(
  handle: string,
  fetcher = fetch,
  signal = AbortSignal.timeout(8000),
  cacheKey = fetcher,
) {
  const state = xWebState(cacheKey);
  if (state.bearer && state.ops.has('UserByScreenName')) {
    const result = await queryXGraphQL(state, 'UserByScreenName', { screenName: handle, withIdentity: true }, fetcher, signal);
    if (result.ok) {
      const user = (result.data.user_result_by_screen_name as { result?: unknown } | undefined)?.result;
      return publicProfileFromUser(user, handle);
    }
    if (!result.stale) return;
    invalidateXWeb(state);
  }
  const url = 'https://x.com/' + handle;
  const response = await fetcher(url, { ...ANON_REQUEST, signal });
  if (response.url.toLowerCase() !== url) return;
  const html = await readPublicPage(response);
  const ssrProfile = publicXProfile(html, handle);
  if (ssrProfile) return ssrProfile;
  const shell = parseXWebShell(html);
  if (!shell) return;
  syncShell(state, shell);
  const [op] = await Promise.all([
    ensureOp(state, shell, 'UserByScreenName', fetcher, signal),
    ensureGuestToken(state, shell.bearer, fetcher, signal),
  ]);
  if (!op) return;
  const result = await queryXGraphQL(state, 'UserByScreenName', { screenName: handle, withIdentity: true }, fetcher, signal);
  if (!result.ok) return;
  const user = (result.data.user_result_by_screen_name as { result?: unknown } | undefined)?.result;
  return publicProfileFromUser(user, handle);
}

async function originalPage(
  author: string,
  id: string,
  fetcher = fetch,
  signal = AbortSignal.timeout(6000),
) {
  const url = 'https://x.com/' + author + '/status/' + id;
  const response = await fetcher(url, { ...ANON_REQUEST, signal });
  if (response.url.toLowerCase() !== url) return '';
  return readPublicPage(response);
}

function isXClientShell(html: string) {
  return html.includes('"isSsrDisabled":true') ||
    html.includes('entry-client-logged-out') ||
    html.includes('window.__INITIAL_DATA__=');
}

interface OembedPost {
  text: string;
  hasMediaLink: boolean;
  hasShortLink: boolean;
  timeMs?: number;
  dateMs?: number;
}

function snowflakeMillis(id: string) {
  if (id.length < 15 || !/^\d{15,20}$/.test(id)) return;
  const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
  if (Number.isSafeInteger(ms) && ms > 0 && ms <= Date.now() + 300000) return ms;
}

function parseOembedHTML(html: string, author: string, id: string): OembedPost | undefined {
  const block = /<blockquote\b[^>]*class="twitter-tweet"[^>]*>([\s\S]*?)<\/blockquote>/i.exec(html)?.[1];
  const rawBody = block && /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1];
  if (rawBody === undefined) return;
  const mediaAnchor = /<a\b[^>]*href="https:\/\/t\.co\/[a-z0-9]+"[^>]*>(?:pic\.twitter\.com|pic\.x\.com)\/[^<]+<\/a>/gi;
  const hasMediaLink = mediaAnchor.test(rawBody);
  const withoutMedia = rawBody.replace(mediaAnchor, '');
  const hasShortLink = /https:\/\/t\.co\/[a-z0-9]+/i.test(withoutMedia);
  const withLinks = withoutMedia
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
      const label = decode(inner.replace(/<[^>]*>/g, '')).trim();
      return /^[@#$]/.test(label) ? label : href;
    })
    .replace(/<[^>]*>/g, '');
  const text = decode(withLinks).trim();
  const datePattern = new RegExp(
    `<a\\b[^>]*href="https:\\/\\/(?:x|twitter)\\.com\\/${author}\\/status\\/${id}(?:\\?[^"]*)?"[^>]*>([^<]+)<\\/a>`,
    'i',
  );
  const dateLabel = datePattern.exec(block!)?.[1]?.trim();
  const parsedDate = dateLabel ? Date.parse(dateLabel + ' UTC') : NaN;
  const dateMs = Number.isSafeInteger(parsedDate) && parsedDate > 0 && parsedDate <= Date.now() + 86400000
    ? parsedDate
    : undefined;
  return { text, hasMediaLink, hasShortLink, timeMs: snowflakeMillis(id), dateMs };
}

async function readOembedPost(
  author: string,
  id: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<OembedPost | undefined> {
  const url = 'https://x.com/' + author + '/status/' + id;
  const query = new URLSearchParams({ url, omit_script: 'true' });
  const response = await fetcher(OEMBED_URL + '?' + query, { ...ANON_REQUEST, signal });
  const text = await readBoundedText(response, 262144);
  if (!text) return;
  try {
    const embed = JSON.parse(text);
    if (
      embed?.type !== 'rich' ||
      typeof embed.url !== 'string' ||
      embed.url.toLowerCase() !== url ||
      typeof embed.author_url !== 'string' ||
      embed.author_url.toLowerCase() !== 'https://x.com/' + author ||
      typeof embed.html !== 'string'
    )
      return;
    return parseOembedHTML(embed.html, author, id);
  } catch {
    return;
  }
}

function oembedToOriginal(oembed: OembedPost, author: string, id: string): Capture | undefined {
  const ms = oembed.timeMs ?? oembed.dateMs;
  if (!ms || !oembed.text) return;
  // Long note_tweets are truncated with an ellipsis in oembed; avoid publishing half a post without DOM text.
  if (oembed.text.endsWith('…') && oembed.text.length >= 250) return;
  return {
    id,
    author,
    time: Math.floor(ms / 1000),
    ...(oembed.timeMs && oembed.timeMs % 1000 ? { timeMs: oembed.timeMs } : {}),
    text: oembed.text,
    visibility: 'public',
  };
}

function normalizedNonLinkText(value: string) {
  return value.replace(postLinks, ' ').replace(/\s+/g, ' ').trim();
}

function confirmDomWithOembed(fallback: Capture, oembed: OembedPost): Capture | undefined {
  if (fallback.visibility === 'private' || fallback.truncated) return;
  const mediaLines: string[] = [];
  const captionLines: string[] = [];
  for (const part of fallback.text.split(/\n\n+/)) {
    const trimmed = part.trim();
    if (/^https:\/\/(?:pbs|video)\.twimg\.com\/\S+$/i.test(trimmed)) mediaLines.push(trimmed);
    else captionLines.push(trimmed);
  }
  // Never attach DOM media unless X's public embed confirms the post carries media.
  if (mediaLines.length && !oembed.hasMediaLink) return;
  const domNorm = normalizedNonLinkText(captionLines.join('\n\n'));
  const embedNorm = normalizedNonLinkText(oembed.text);
  const matches =
    domNorm === embedNorm ||
    (embedNorm.endsWith('…') && embedNorm.length >= 100 && domNorm.startsWith(embedNorm.slice(0, -1).trimEnd()));
  if (!matches) return;
  const ms = oembed.timeMs;
  if (!ms && oembed.dateMs !== undefined && Math.abs(fallback.time * 1000 - oembed.dateMs) > 48 * 3600 * 1000) return;
  const time = ms ? Math.floor(ms / 1000) : fallback.time;
  const timeMs = ms && ms % 1000 ? ms : fallback.timeMs;
  // For plain text posts with no links or attachments, prefer the verified oembed text directly.
  const text = !mediaLines.length && !fallback.hasQuoteCard && !oembed.hasShortLink && !oembed.hasMediaLink && !oembed.text.endsWith('…')
    ? oembed.text
    : fallback.text;
  if (!text.trim()) return;
  return {
    id: fallback.id,
    author: fallback.author,
    time,
    ...(timeMs ? { timeMs } : {}),
    text,
    visibility: 'public',
    ...(fallback.posters?.length ? { posters: fallback.posters } : {}),
    ...(fallback.videos?.length ? { videos: fallback.videos } : {}),
  };
}

export async function readPublicXOriginal(
  author: string,
  id: string,
  fetcher = fetch,
  signal = AbortSignal.timeout(6000),
  cacheKey = fetcher,
) {
  const state = xWebState(cacheKey);
  if (state.graphqlRetryAt > Date.now()) {
    const oembed = await readOembedPost(author, id, fetcher, signal);
    return oembed && oembedToOriginal(oembed, author, id);
  }
  if (state.bearer && state.ops.has('TweetResultByRestId')) {
    const result = await queryXGraphQL(state, 'TweetResultByRestId', { restId: id, withFocalTweet: true }, fetcher, signal);
    if (result.ok) {
      const record = (result.data.tweet_result_by_rest_id as { result?: ReturnType<typeof tweetRecord> } | undefined)?.result;
      return extractedPost(record, author, id);
    }
    if (!result.stale) {
      state.graphqlRetryAt = Date.now() + GRAPHQL_BACKOFF_MS;
      const oembed = await readOembedPost(author, id, fetcher, signal);
      return oembed && oembedToOriginal(oembed, author, id);
    }
    invalidateXWeb(state);
  }
  const html = await originalPage(author, id, fetcher, signal);
  const ssrRecord = tweetRecord(html);
  if (ssrRecord) return extractedPost(ssrRecord, author, id);
  const shell = parseXWebShell(html);
  if (shell) {
    syncShell(state, shell);
    const [op] = await Promise.all([
      ensureOp(state, shell, 'TweetResultByRestId', fetcher, signal),
      ensureGuestToken(state, shell.bearer, fetcher, signal),
    ]);
    if (op) {
      const result = await queryXGraphQL(state, 'TweetResultByRestId', { restId: id, withFocalTweet: true }, fetcher, signal);
      if (result.ok) {
        const record = (result.data.tweet_result_by_rest_id as { result?: ReturnType<typeof tweetRecord> } | undefined)?.result;
        return extractedPost(record, author, id);
      }
    }
  }
  if (shell || isXClientShell(html)) {
    state.graphqlRetryAt = Date.now() + GRAPHQL_BACKOFF_MS;
    const oembed = await readOembedPost(author, id, fetcher, signal);
    return oembed && oembedToOriginal(oembed, author, id);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function* timelineTweets(thread: any) {
  for (const step of thread?.instructions ?? []) {
    if (step?.__typename !== 'TimelineAddEntries') continue;
    for (const entry of step.entries ?? []) {
      const content = entry?.content;
      const items = Array.isArray(content?.items) ? content.items : [{ item: content }];
      for (const row of items) {
        const item = row?.item?.itemContent ?? row?.item?.content;
        const tweet = item?.tweet_results?.result;
        if (tweet) yield tweet;
      }
    }
  }
}

function* conversationTweets(html: string) {
  // Only direct timeline items, never quoted or recommended posts inside them.
  for (const [literal] of html.matchAll(/"\{\\"data\\":\{\\"threaded_conversation_with_injections_v2\\":(?:[^"\\]|\\.)*"/g)) {
    try {
      const thread = JSON.parse(JSON.parse(literal)).data.threaded_conversation_with_injections_v2;
      yield* timelineTweets(thread);
    } catch { /* Partial conversation data must not lose the verified original. */ }
  }
}

function extractedThread(
  record: ReturnType<typeof tweetRecord>,
  replies: Iterable<ReturnType<typeof tweetRecord>>,
  author: string,
  id: string,
): Capture[] {
  const root = extractedPost(record, author, id);
  if (!root) return [];
  const userId = record.core.user_results.result.rest_id;
  const children = new Map<string, Capture[]>();
  const seen = new Set([id]);
  for (const tweet of replies) {
    try {
      const childId = tweet?.rest_id;
      const user = tweet?.core?.user_results?.result;
      if (typeof childId !== 'string' || !/^\d{1,20}$/.test(childId) || seen.has(childId) ||
          user?.privacy?.protected !== false || (userId && user.rest_id !== userId)) continue;
      const reply = extractedPost(tweet, author, childId);
      if (reply?.replyTo?.author !== author || reply.text.length > 120000) continue;
      seen.add(childId);
      const parent = reply.replyTo.id;
      const siblings = children.get(parent) ?? [];
      siblings.push(reply);
      children.set(parent, siblings);
    } catch { /* An incomplete item does not invalidate its siblings. */ }
  }
  // X may return replies out of order. Every edge must lead back to this post.
  const posts = [root];
  for (const post of posts) {
    for (const child of children.get(post.id) ?? []) {
      if (posts.length === 50) return posts;
      posts.push(child);
    }
  }
  return posts;
}

/** Profiles can collapse an entire thread to its first post. Only profile backup
 * follows self-replies in the signed-out original, never proof checks or tips. */
export async function readPublicXThread(
  author: string,
  id: string,
  fetcher = fetch,
  signal = AbortSignal.timeout(10000),
  cacheKey = fetcher,
  fallback?: Capture | 'none',
): Promise<Capture[]> {
  const state = xWebState(cacheKey);
  const viaOembed = async () => {
    if (fallback === 'none') return [];
    const oembed = await readOembedPost(author, id, fetcher, signal);
    if (!oembed) return [];
    const verified = fallback ? confirmDomWithOembed(fallback, oembed) : oembedToOriginal(oembed, author, id);
    return verified ? [verified] : [];
  };
  if (state.graphqlRetryAt > Date.now()) return viaOembed();
  const queryThread = async (): Promise<{ done: true; posts: Capture[] } | { done: false; stale?: boolean }> => {
    const useDetail = state.ops.has('TweetDetail');
    const opName: OpName = useDetail ? 'TweetDetail' : 'TweetResultByRestId';
    const vars = useDetail
      ? { focalTweetId: id, withFocalTweet: true, withRuxInjections: false }
      : { restId: id, withFocalTweet: true };
    const result = await queryXGraphQL(state, opName, vars, fetcher, signal);
    if (!result.ok) return { done: false, stale: result.stale };
    if (!useDetail) {
      const record = (result.data.tweet_result_by_rest_id as { result?: ReturnType<typeof tweetRecord> } | undefined)?.result;
      return { done: true, posts: extractedThread(record, [], author, id) };
    }
    const tweets = [...timelineTweets(result.data.threaded_conversation_with_injections_v2)];
    // TweetDetail's top-level tweet_result_by_rest_id is a slim metadata projection (missing
    // media expanded_url, video variants, display_text_range and privacy). The full focal
    // Tweet record lives inside the timeline items.
    let record = tweets.find(tweet => String(tweet?.rest_id) === id);
    if (!record) {
      const head = (result.data.tweet_result_by_rest_id as { result?: { __typename?: string } } | undefined)?.result;
      if (head?.__typename === 'Tweet' && state.ops.has('TweetResultByRestId')) {
        const single = await queryXGraphQL(state, 'TweetResultByRestId', { restId: id, withFocalTweet: true }, fetcher, signal);
        if (single.ok) record = (single.data.tweet_result_by_rest_id as { result?: ReturnType<typeof tweetRecord> } | undefined)?.result;
      }
    }
    return { done: true, posts: extractedThread(record, tweets, author, id) };
  };
  if (state.bearer && state.ops.has('TweetDetail')) {
    const first = await queryThread();
    if (first.done) return first.posts;
    if (!first.stale) {
      state.graphqlRetryAt = Date.now() + GRAPHQL_BACKOFF_MS;
      return viaOembed();
    }
    invalidateXWeb(state);
  }
  const html = await originalPage(author, id, fetcher, signal);
  const ssrRecord = tweetRecord(html);
  if (ssrRecord) return extractedThread(ssrRecord, conversationTweets(html), author, id);
  const shell = parseXWebShell(html);
  if (shell) {
    syncShell(state, shell);
    const [detailOp] = await Promise.all([
      ensureOp(state, shell, 'TweetDetail', fetcher, signal),
      ensureGuestToken(state, shell.bearer, fetcher, signal),
    ]);
    if (!detailOp && !state.ops.has('TweetResultByRestId')) {
      await ensureOp(state, shell, 'TweetResultByRestId', fetcher, signal);
    }
    if (state.ops.has('TweetDetail') || state.ops.has('TweetResultByRestId')) {
      const second = await queryThread();
      if (second.done) return second.posts;
    }
  }
  if (shell || isXClientShell(html)) {
    state.graphqlRetryAt = Date.now() + GRAPHQL_BACKOFF_MS;
    return viaOembed();
  }
  return [];
}

async function readPublicPage(response: Response) {
  if (!response.headers.get('content-type')?.startsWith('text/html')) return '';
  return readBoundedText(response, MAX_RESPONSE_BYTES);
}
