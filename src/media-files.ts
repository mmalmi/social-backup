import type { Archive, MediaReference, MediaFile } from './types.ts';
import { errorMessage } from './types.ts';
import type { Event } from 'nostr-tools/pure';
import type { Store } from '@hashtree/core';
import { readOnlyStore } from './blocks.ts';
import { HashTree, sha256 } from '@hashtree/core';
import { DexieStore } from '@hashtree/dexie';
import { encodeAuthorizationHeader } from 'nostr-tools/nipb7';
import { hex, unhex } from './model.ts';
import { blossomCopyURL, blossomHash, isBlossomFileURL, localMediaRef, mediaLocation } from './media-refs.ts';

type Progress = (done: number, total: number) => void;
interface DownloadOptions {
  server?: string;
  servers?: string[];
  maxBytes: number;
  fetcher: typeof fetch;
  resolveServers: () => Promise<string[]>;
  signal?: AbortSignal;
}
interface BackupOptions extends Partial<Omit<DownloadOptions, 'maxBytes'>> {
  include?: (ref: MediaReference) => boolean;
  maxMiB?: number;
  progress?: Progress;
}

export const openMediaBlocks = (db: Pick<Archive, 'name'>) => new DexieStore(db.name + '-media');
export const DEFAULT_MEDIA_MIB = 64;

// Earlier imports could leave a reference pending even when another post had backed up the same hash.
export async function reconcileMediaRefs(db: Archive, refs: MediaReference[], files: MediaFile[]) {
  const unlinked = refs.filter(ref => !ref.sha256 && !ref.invalidHash);
  if (!unlinked.length || !files.length) return;
  const byHash = new Map(files.map(file => [file.sha256, file]));
  // A bare URL can be shared by multiple posts. Only reuse it when every saved occurrence agrees.
  const byURL = new Map<string, string | undefined>();
  function remember(url: string, hash: string) {
    byURL.set(url, byURL.has(url) && byURL.get(url) !== hash ? undefined : hash);
  }
  for (const ref of refs) if (ref.sha256 && !ref.invalidHash) remember(ref.url, ref.sha256);
  for (const file of files) for (const url of Object.values(file.copyUrls ?? {})) remember(url, file.sha256);
  const knownFile = (ref: MediaReference) => byHash.get(ref.expected ?? byURL.get(ref.url) ?? '');
  const missing = unlinked.filter(ref => knownFile(ref));
  if (!missing.length) return;
  const tx = db.transaction('mediaRefs', 'readwrite');
  for (const ref of missing) {
    const current = await tx.store.get([ref.eventId, ref.url]);
    if (!current) continue;
    const linked = localMediaRef(current, knownFile(current));
    if (linked !== current) await tx.store.put(linked);
    Object.assign(ref, linked);
  }
  await tx.done;
}

export function mediaSourceURL(ref: MediaReference, servers: string[]) {
  const source = mediaLocation(ref.url, servers);
  if (source) return source.href;
  if (ref.url.startsWith('blossom:') && !ref.invalidHash && ref.expected) {
    const server = [...ref.servers, ...servers].find(origin => mediaLocation(origin, servers));
    if (server) return new URL('/' + ref.expected, server).href;
  }
}

/** User-requested availability check. A HEAD response is separate from a local file or a Blossom receipt. */
export async function checkMediaSource(db: Archive, ref: MediaReference, url: string, servers: string[], signal: AbortSignal, fetcher = fetch) {
  let result: string;
  let response: Response | undefined;
  try {
    if (!mediaLocation(url, servers)) throw Error('Choose a public file or a configured mirror.');
    response = await accountFetch(signal, fetcher)(url, { method: 'HEAD', credentials: 'omit', redirect: 'error',
      referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (response.ok) result = response.headers.get('content-type')?.toLowerCase().includes('text/html')
      ? 'Source returned a web page' : 'Source reachable';
    else result = [405, 501].includes(response.status) ? 'Server does not support link checks' : 'Link check returned HTTP ' + response.status;
  } catch { signal.throwIfAborted(); result = 'Could not reach the source without cookies'; }
  signal.throwIfAborted();
  const tx = db.transaction(['mediaRefs', 'mediaFiles', 'blossomOutbox'], 'readwrite');
  const refs = tx.objectStore('mediaRefs');
  const current = await refs.get([ref.eventId, ref.url]);
  if (current) {
    const source = new URL(url), hash = current.sha256 ?? current.expected;
    let server: string | undefined;
    if (hash && !current.invalidHash && servers.includes(source.origin) && isBlossomFileURL(source, hash) &&
        result === 'Source reachable' && response?.status === 200) {
      const files = tx.objectStore('mediaFiles'), file = await files.get(hash);
      const length = response.headers.get('Content-Length');
      const validLength =
        length === null ||
        (/^\d+$/.test(length) && Number.isSafeInteger(Number(length)) && (file?.size ? Number(length) > 0 : Number(length) === 0));
      if (!file || validLength) {
        server = source.origin;
        result = 'Copy found on ' + source.host;
        if (file) {
          await files.put(withBlossomCopy(file, source.origin, url));
          await tx.objectStore('blossomOutbox').delete([hash, source.origin]);
        }
      } else result = 'Source returned an empty or invalid file';
    }
    await refs.put({ ...current, sourceCheck: { url, at: Date.now(), result, server } });
  }
  await tx.done;
}

export function withBlossomCopy(file: MediaFile, server: string, url: string, verifiedPostUrl?: string): MediaFile {
  const copy = { ...file, copies: [...new Set([...file.copies, server])], copyUrls: { ...file.copyUrls, [server]: url } };
  if (verifiedPostUrl) copy.postUrls = { ...file.postUrls, [server]: verifiedPostUrl };
  else if (file.postUrls?.[server] && file.copyUrls?.[server] !== url) {
    copy.postUrls = { ...file.postUrls };
    delete copy.postUrls[server];
  }
  return copy;
}

// Keep the request timeout and the account's cancellation signal active through the response body.
export function accountFetch(signal: AbortSignal, fetcher = fetch): typeof fetch {
  return (url, options) => {
    const timeout = options?.signal;
    if (!timeout) return fetcher(url, { ...options, signal });
    if (AbortSignal.any)
      return fetcher(url, { ...options, signal: AbortSignal.any([signal, timeout]) });
    signal.throwIfAborted();
    timeout.throwIfAborted();
    const controller = new AbortController();
    for (const source of [signal, timeout])
      source.addEventListener('abort', () => controller.abort(source.reason), {
        once: true,
        signal: controller.signal,
      });
    return fetcher(url, { ...options, signal: controller.signal });
  };
}

export async function download(
  url: string,
  expected: string | undefined,
  maxBytes: number,
  fetcher: typeof fetch,
  retryHash?: boolean,
) {
  const response = await fetcher(url, {
    cache: retryHash ? 'reload' : expected ? 'force-cache' : 'default',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(90000),
  });
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const reader = response.body?.getReader();
  try {
    if (!response.ok || response.status === 206) throw new DownloadHTTPError(response.status);
    if (!reader) throw Error('Empty response.');
    if (!expected && /^(text\/html|application\/xhtml\+xml)$/.test(mime ?? ''))
      throw Error('Source returned a web page.');
    const limitMessage = 'Exceeds the ' + maxBytes / 1048576 + ' MiB file limit.';
    if (Number(response.headers.get('content-length')) > maxBytes) throw Error(limitMessage);
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw Error(limitMessage);
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const hash = hex(await sha256(bytes));
    if (expected && hash !== expected) throw Error('SHA-256 mismatch.');
    return { bytes, hash, mime };
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

class DownloadHTTPError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('HTTP ' + status);
    this.status = status;
  }
}

async function fetchAttachment(
  ref: MediaReference,
  { server, servers, resolveServers, maxBytes, fetcher, signal }: DownloadOptions,
) {
  const tried = new Set();
  let failure = 'No download location for this hash.';
  let cause: unknown;
  async function trySources(urls: string[]) {
    for (const url of urls) {
      const source = mediaLocation(url, servers ?? (server ? [server] : []));
      if (!source || tried.has(url)) continue;
      tried.add(url);
      try {
        const downloaded = await download(
          url,
          ref.expected || blossomHash(source),
          maxBytes,
          fetcher,
          ref.error?.includes('SHA-256 mismatch'),
        );
        return { ...downloaded, source };
      } catch (error) {
        signal?.throwIfAborted();
        cause = error;
        failure = new URL(url).host + ' — ' + errorMessage(error);
      }
    }
  }
  const hashed = (servers: (string | undefined)[]) =>
    servers.filter(Boolean).map((s) => new URL('/' + ref.expected, s).href);
  const direct = await trySources([
    ref.url,
    ...ref.fallbacks,
    ...(ref.expected ? hashed([...ref.servers, ...(servers ?? [server])]) : []),
  ]);
  if (direct) return direct;
  if (ref.expected) {
    const mirrored = await trySources(hashed(await resolveServers()));
    if (mirrored) return mirrored;
  }
  throw Error(failure, { cause });
}

export async function storeDownloadedFile(
  db: Archive,
  blocks: DexieStore,
  result: { bytes: Uint8Array; hash: string; mime?: string },
): Promise<MediaFile> {
  const existing = await db.get('mediaFiles', result.hash);
  if (existing) return existing;
  const keys = new Set<string>();
  // DexieStore returns false on a failed write. Commit the CID only after
  // every immutable block is durable. Interrupted writes are safe to repeat.
  const tree = new HashTree({
    store: {
      get: (key) => blocks.get(key),
      has: (key) => blocks.has(key),
      delete: (key) => blocks.delete(key),
      async put(key, bytes) {
        if (!(await blocks.has(key)) && !(await blocks.put(key, bytes)))
          throw Error('Could not write the media block to IndexedDB.');
        keys.add(hex(key));
        return true;
      },
    },
  });
  const { cid, size } = await tree.putFile(result.bytes);
  const file = {
    sha256: result.hash,
    size,
    mime: result.mime || 'application/octet-stream',
    cid: { hash: hex(cid.hash), key: hex(cid.key!) },
    blocks: [...keys],
    copies: [],
  };
  const tx = db.transaction('mediaFiles', 'readwrite');
  const concurrent = await tx.store.get(result.hash);
  if (!concurrent) await tx.store.add(file);
  await tx.done;
  return concurrent ?? file;
}

async function saveReference(
  db: Archive,
  blocks: DexieStore,
  ref: MediaReference,
  options: DownloadOptions,
) {
  if (ref.invalidHash) throw Error('Conflicting or invalid SHA-256 metadata.');
  const matches = await db.getAllFromIndex('mediaRefs', 'url', ref.url);
  const video = matches.some(row => row.videoCapture);
  let hash = ref.expected || matches.find(row => row.sha256)?.sha256;
  const cached = hash && await db.get('mediaFiles', hash);
  if (!cached || (video && !cached.mime.startsWith('video/'))) {
    const result = await fetchAttachment(ref, options);
    if (video) {
      const { bytes, mime } = result;
      if ((!mime || mime === 'application/octet-stream') && bytes.length >= 12 &&
          String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp') result.mime = 'video/mp4';
      if (!bytes.length || !/^video\/(?:mp4|webm|quicktime|ogg)$/.test(result.mime ?? ''))
        throw Error('The video source did not return a supported video file.');
    }
    hash = result.hash;
    const stored = await storeDownloadedFile(db, blocks, { ...result, mime: result.mime || ref.mime });
    const { source } = result;
    const confirmed = (options.servers ?? [options.server]).includes(source.origin) && isBlossomFileURL(source, hash);
    const mime = video && result.mime !== stored.mime ? result.mime : undefined;
    if (confirmed || mime) {
      const tx = db.transaction(['mediaFiles', 'blossomOutbox'], 'readwrite');
      const files = tx.objectStore('mediaFiles');
      const current = await files.get(hash);
      if (current) {
        const file = mime ? { ...current, mime } : current;
        await files.put(confirmed ? withBlossomCopy(file, source.origin, source.href) : file);
        if (confirmed) await tx.objectStore('blossomOutbox').delete([hash, source.origin]);
      }
      await tx.done;
    }
  }
  if (!hash) throw Error('Missing media digest.');
  const tx = db.transaction('mediaRefs', 'readwrite');
  for (const same of await tx.store.index('url').getAll(ref.url)) {
    if (same.invalidHash || (same.expected && same.expected !== hash)) continue;
    await tx.store.put({ ...same, error: undefined, retryAt: undefined, sha256: hash,
      status: same.poster ? 'poster only' : 'saved' });
  }
  await tx.done;
}

export async function backupMedia(
  db: Archive,
  {
    server,
    servers,
    maxMiB = DEFAULT_MEDIA_MIB,
    resolveServers = async () => [],
    progress = () => {},
    include,
    fetcher = fetch,
    signal,
  }: BackupOptions = {},
) {
  const refs = (await db.getAll('mediaRefs')).filter((ref) => !ref.sha256 && (!include || include(ref)));
  const blocks = openMediaBlocks(db);
  let unavailable = 0,
    done = 0;
  try {
    for (const ref of refs) {
      progress(done, refs.length);
      try {
        await saveReference(db, blocks, ref, {
          server, servers,
          maxBytes: maxMiB * 1048576,
          fetcher,
          resolveServers,
          signal,
        });
      } catch (error) {
        signal?.throwIfAborted();
        const cause = error instanceof Error ? error.cause : undefined;
        const retryable = cause instanceof TypeError || (cause instanceof DOMException && cause.name === 'TimeoutError') ||
          (cause instanceof DownloadHTTPError && (cause.status === 408 || cause.status === 429 || cause.status >= 500));
        // The source may have been reverified or made private during the download.
        const tx = db.transaction('mediaRefs', 'readwrite');
        const current = await tx.store.get([ref.eventId, ref.url]);
        if (current && !current.sha256) await tx.store.put({ ...current, status: 'unavailable', error: errorMessage(error),
          retryAt: current.videoCapture && retryable ? Date.now() + 300000 : undefined });
        await tx.done;
        unavailable++;
      }
      done++;
    }
  } finally {
    blocks.close();
  }
  return { saved: done - unavailable, unavailable };
}

export async function readMediaFile(store: Pick<Store, 'get'>, file: MediaFile) {
  const cid = { hash: unhex(file.cid.hash), key: unhex(file.cid.key) };
  const bytes = await new HashTree({ store: readOnlyStore(store.get.bind(store)) }).readFile(cid, {
    maxBytes: file.size,
  });
  if (!bytes || bytes.length !== file.size || hex(await sha256(bytes)) !== file.sha256)
    throw Error('Could not restore media file ' + file.sha256 + '.');
  return bytes;
}

export class BlossomResponseError extends Error {
  readonly status: number;
  readonly retryAt?: number;
  constructor(operation: string, response: Response) {
    super('Blossom ' + operation + ' returned HTTP ' + response.status + '.');
    this.status = response.status;
    const hint = response.headers.get('Retry-After');
    if (hint) {
      const value = /^\d+$/.test(hint) ? Date.now() + Number(hint) * 1000 : Date.parse(hint);
      if (Number.isFinite(value) && value > Date.now()) this.retryAt = value;
    }
  }
}

export async function putBlossom(
  server: string,
  hash: string,
  bytes: Uint8Array,
  mime: string,
  auth: Event,
  fetcher = fetch,
) {
  const res = await fetcher(new URL('/upload', server).href, {
    method: 'PUT',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: {
      Authorization: encodeAuthorizationHeader(auth),
      'Content-Type': mime,
      'X-SHA-256': hash,
    },
    body: bytes as Uint8Array<ArrayBuffer>,
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new BlossomResponseError('upload', res);
  const descriptor = await res.json();
  const returnedHash =
    typeof descriptor?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(descriptor.sha256)
      ? descriptor.sha256.toLowerCase()
      : undefined;
  const size =
    typeof descriptor?.size === 'string' && /^\d+$/.test(descriptor.size)
      ? Number(descriptor.size)
      : descriptor?.size;
  const validSize =
    size === undefined ||
    (typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      (bytes.byteLength ? size > 0 : size === 0));
  if (
    typeof descriptor?.url !== 'string' ||
    !returnedHash ||
    !blossomCopyURL(descriptor.url, server, returnedHash) ||
    !validSize
  )
    throw Error('The media backup server returned a mismatched file.');
  return new URL(descriptor.url).href;
}
