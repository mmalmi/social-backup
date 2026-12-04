import type { Archive, BlossomDelivery, MediaFile, Settings } from './types.ts';
import { errorMessage } from './types.ts';
import { openMediaBlocks, putBlossom, readMediaFile, withBlossomCopy, BlossomResponseError } from './media-files.ts';
import { xImageURLs, publicCopyURL } from './capture-media.ts';
import { activeVideoRefs } from './capture-videos.ts';
import { blossomHash, isBlossomFileURL, publicMediaURL } from './media-refs.ts';
import { getExtension } from 'nostr-tools/nipb7';
import { shareableMediaHashes } from './legacy-x.ts';
import type { Event } from 'nostr-tools/pure';

// Persist one intent per blob and destination. A manual sync rechecks past receipts.
export async function queueBlossom(
  db: Archive,
  hashes: Iterable<string>,
  servers: string[],
  { check = false, capturedVideo = false, resetServerRetry = check, forPost = false }:
    { check?: boolean; capturedVideo?: boolean; resetServerRetry?: boolean; forPost?: boolean } = {},
) {
  const tx = db.transaction(['mediaFiles', 'blossomOutbox', 'meta'], 'readwrite');
  if (resetServerRetry) for (const server of servers) tx.objectStore('meta').delete(['blossomRetry', server]);
  let count = 0;
  for (const hash of hashes) {
    const file = await tx.objectStore('mediaFiles').get(hash);
    if (!file) continue;
    for (const server of servers) {
      const needsPostUrl = forPost && publicMediaURL(server) && !file.postUrls?.[server];
      if (!check && !needsPostUrl && file.copies.includes(server)) continue;
      const store = tx.objectStore('blossomOutbox');
      const old = await store.get([hash, server]);
      if (!old || check || (needsPostUrl && !old.forPost) || (capturedVideo && !old.capturedVideo)) {
        const row = old ?? { hash, server, check: false, attempts: 0 };
        if (check) Object.assign(row, { check: true, attempts: 0, retryAt: undefined, error: undefined });
        if (capturedVideo) row.capturedVideo = true;
        if (needsPostUrl) row.forPost = true;
        await store.put(row);
      }
      count++;
    }
  }
  await tx.done;
  return count;
}

function matchesFileHeaders(response: Response, file: MediaFile) {
  const length = response.headers.get('content-length');
  return response.status === 200 && (length === null || Number(length) === file.size) &&
    (!response.headers.get('content-type')?.toLowerCase().includes('text/html') || file.mime === 'text/html');
}

// A server can return a CDN URL or a filename extension in its receipt. Check that exact link as well as /<hash>.
async function findCopy(db: Archive, file: MediaFile, server: string, fetcher: typeof fetch) {
  const canonical = new URL('/' + file.sha256, server).href;
  let preferred = file.copyUrls?.[server];
  if (!preferred) {
    const refs = await db.getAllFromIndex('mediaRefs', 'sha256', file.sha256);
    preferred = refs.find(ref => {
      if (!URL.canParse(ref.url)) return false;
      const url = new URL(ref.url);
      return url.origin === server && isBlossomFileURL(url, file.sha256);
    })?.url;
  }
  let missing = true;
  for (const url of new Set([preferred ?? canonical, canonical])) {
    try {
      const response = await fetcher(url, { method: 'HEAD', cache: 'no-store', credentials: 'omit',
        redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
      if (response.ok) {
        if (matchesFileHeaders(response, file)) return { url, missing: false };
        throw Error('The server returned unexpected file headers.');
      }
      if (![404, 410].includes(response.status)) missing = false;
      if (![401, 403, 404, 405, 410, 501].includes(response.status)) throw new BlossomResponseError('check', response);
    } catch (error) {
      if (url === canonical || (error instanceof BlossomResponseError && error.status === 429)) throw error;
      missing = false;
    }
  }
  return { url: undefined, missing };
}

// A successful HEAD on the generic /<hash> path is ambiguous in older archives.
// Ask for the upload receipt when we have only that observation.
function savedPostReceipt(file: MediaFile, row: BlossomDelivery, legacyReceipts: Map<string, string>) {
  if (row.receipt) return row.receipt;
  for (const cached of [file.copyUrls?.[row.server], legacyReceipts.get(row.server + '/' + file.sha256)]) {
    if (!cached || !publicCopyURL(cached)) continue;
    const url = new URL(cached);
    if (url.origin === row.server && isBlossomFileURL(url, file.sha256)) continue;
    if (blossomHash(url) === file.sha256) return cached;
  }
}

async function verifyPostURL(file: MediaFile, receipt: string, fetcher: typeof fetch) {
  if (!publicCopyURL(receipt)) throw Error('The media backup server returned an unusable public link.');
  const url = new URL(receipt);
  if (blossomHash(url) !== file.sha256) throw Error('The media URL has a different SHA-256.');
  if (!url.pathname.toLowerCase().endsWith('/' + file.sha256)) return receipt;
  // An extensionless receipt needs a displayable link. Check that alias on the returned host.
  const imageType = /^image\/(bmp|heic|heif|jpg|tiff)$/i.exec(file.mime)?.[1];
  url.pathname += getExtension(file.mime) || (imageType ? '.' + imageType.toLowerCase() : '.bin');
  const response = await fetcher(url.href, { method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (response.status !== 200) throw new BlossomResponseError('file link check', response);
  if (!matchesFileHeaders(response, file)) throw Error('The public media link returned unexpected file headers.');
  return url.href;
}

export async function deliverBlossom(
  db: Archive,
  servers: string[],
  options: {
    captureHandle?: string;
    settings?: Settings;
    authorize: (hash: string, server: string) => Promise<Event>;
    fetcher: typeof fetch;
    signal: AbortSignal;
    onCopy?: (hash: string, server: string, url: string) => Promise<void>;
  },
) {
  const pending = await db.getAll('blossomOutbox');
  if (!pending.length) return;
  const allowed = await shareableMediaHashes(db);
  // Public X drafts can upload before the signed note and its media references exist.
  const drafts = await db.getAll('drafts');
  const publicImages = new Set(
    drafts
      .filter(
        (p) => !('source' in p) && p.author === options.captureHandle && p.visibility === 'public',
      )
      .flatMap((p) => xImageURLs(p.text)),
  );
  const legacyReceipts = new Map<string, string>();
  for (const url of publicImages) {
    const receipt = await db.get('xMedia', url);
    if (!receipt?.hash) continue;
    allowed.add(receipt.hash);
    if (receipt.url) legacyReceipts.set(receipt.server + '/' + receipt.hash, receipt.url);
  }
  const blocks = openMediaBlocks(db);
  async function deliver(row: BlossomDelivery) {
    const { hash, server } = row;
    const key: [string, string] = [hash, server];
    const file = await db.get('mediaFiles', hash);
    if (!file || (!row.check && file.copies.includes(server) && (!row.forPost || file.postUrls?.[server]))) {
      await db.delete('blossomOutbox', key);
      return;
    }
    if (!row.capturedVideo && !allowed.has(hash)) return;
    if ((row.retryAt ?? 0) > Date.now()) return;
    let url: string | undefined, postUrl: string | undefined;
    try {
      // Recheck the public draft or signed source after reading potentially large local files.
      // A retry can outlive a capture setting or an audience change.
      const videoAllowed = async () => !!options.settings && (await activeVideoRefs(
        db, options.settings, await db.getAllFromIndex('mediaRefs', 'sha256', hash),
      )).length > 0;
      if (row.capturedVideo && !await videoAllowed()) return;
      // An earlier PUT can have succeeded even when its response or local receipt was lost.
      const forPost = row.forPost && !file.postUrls?.[server];
      const copy = forPost
        ? { url: savedPostReceipt(file, row, legacyReceipts), missing: false }
        : await findCopy(db, file, server, options.fetcher);
      url = copy.url;
      // Some servers accept uploads but reject HEAD. Keep their existing receipt until a check confirms removal.
      if (!forPost && !url && !copy.missing && file.copies.includes(server))
        url = file.copyUrls?.[server] ?? new URL('/' + hash, server).href;
      if (!url) {
        if (file.copies.includes(server) && copy.missing) {
          const tx = db.transaction('mediaFiles', 'readwrite');
          const current = await tx.store.get(hash);
          if (current) {
            const copyUrls = { ...current.copyUrls };
            const postUrls = { ...current.postUrls };
            delete copyUrls[server];
            delete postUrls[server];
            await tx.store.put({ ...current, copies: current.copies.filter(s => s !== server), copyUrls, postUrls });
          }
          await tx.done;
        }
        const bytes = await readMediaFile(blocks, file);
        const auth = await options.authorize(hash, server);
        if (row.capturedVideo && !await videoAllowed()) return;
        options.signal.throwIfAborted();
        url = await putBlossom(server, hash, bytes, file.mime, auth, options.fetcher);
        if (publicMediaURL(server)) {
          if (!publicCopyURL(url)) throw Error('The media backup server returned an unusable public link.');
          if (!new URL(url).pathname.toLowerCase().endsWith('/' + hash)) postUrl = url;
          else if (forPost) row.receipt = url;
        }
      }
      if (forPost && !postUrl) postUrl = await verifyPostURL(file, url, options.fetcher);
    } catch (error) {
      options.signal.throwIfAborted();
      const attempts = row.attempts + 1;
      const backoff = Date.now() + Math.min(21600000, 300000 * 2 ** Math.min(attempts - 1, 7));
      const retryAt =
        error instanceof BlossomResponseError ? Math.max(backoff, error.retryAt ?? 0) : backoff;
      const pause =
        error instanceof TypeError ||
        (error instanceof DOMException && error.name === 'TimeoutError') ||
        (error instanceof BlossomResponseError && (error.status === 429 || error.status >= 500));
      if (pause) await db.put('meta', retryAt, ['blossomRetry', server]);
      await db.put('blossomOutbox', { ...row, attempts, retryAt, error: errorMessage(error) });
      return pause;
    }
    const tx = db.transaction(['mediaFiles', 'blossomOutbox'], 'readwrite');
    const current = await tx.objectStore('mediaFiles').get(hash);
    if (current)
      await tx.objectStore('mediaFiles').put(withBlossomCopy(current, server, url, postUrl));
    await tx.objectStore('blossomOutbox').delete(key);
    await tx.done;
    await options.onCopy?.(hash, server, url);
  }
  try {
    const results = await Promise.allSettled(
      servers.map(async (server) => {
        const until = (await db.get('meta', ['blossomRetry', server])) as number | undefined;
        if (until && until > Date.now()) return;
        for (const row of pending) {
          options.signal.throwIfAborted();
          if (row.server === server && (await deliver(row))) break;
        }
      }),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  } finally {
    blocks.close();
  }
}
