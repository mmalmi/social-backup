import type { Archive, BlossomDelivery, MediaFile, Settings } from './types.ts';
import { errorMessage } from './types.ts';
import { openMediaBlocks, putBlossom, readMediaFile, withBlossomCopy, BlossomResponseError } from './media-files.ts';
import { xImageURLs, publicCopyURL } from './capture-media.ts';
import { activeVideoRefs } from './capture-videos.ts';
import { isBlossomFileURL, publicMediaURL } from './media-refs.ts';
import { shareableMediaHashes } from './legacy-x.ts';
import type { Event } from 'nostr-tools/pure';

// Persist one intent per blob and destination. A manual sync rechecks past receipts.
export async function queueBlossom(
  db: Archive,
  hashes: Iterable<string>,
  servers: string[],
  check: boolean,
  capturedVideo = false,
  resetServerRetry = check,
) {
  const tx = db.transaction(['mediaFiles', 'blossomOutbox', 'meta'], 'readwrite');
  if (resetServerRetry) for (const server of servers) tx.objectStore('meta').delete(['blossomRetry', server]);
  let count = 0;
  for (const hash of hashes) {
    const file = await tx.objectStore('mediaFiles').get(hash);
    if (!file) continue;
    for (const server of servers) {
      if (!check && file.copies.includes(server)) continue;
      const store = tx.objectStore('blossomOutbox');
      const old = await store.get([hash, server]);
      if (check || !old) await store.put({ hash, server, attempts: 0, check, ...(capturedVideo && { capturedVideo }) });
      count++;
    }
  }
  await tx.done;
  return count;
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
        const length = response.headers.get('Content-Length');
        if (response.status === 200 && (length === null || Number(length) === file.size) &&
            (!response.headers.get('Content-Type')?.toLowerCase().includes('text/html') || file.mime === 'text/html'))
          return { url, missing: false };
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
  for (const url of publicImages) {
    const receipt = await db.get('xMedia', url);
    if (receipt?.hash) allowed.add(receipt.hash);
  }
  const blocks = openMediaBlocks(db);
  async function deliver(row: BlossomDelivery) {
    const { hash, server } = row;
    const key: [string, string] = [hash, server];
    const file = await db.get('mediaFiles', hash);
    if (!file || (!row.check && file.copies.includes(server))) {
      await db.delete('blossomOutbox', key);
      return;
    }
    if (!row.capturedVideo && !allowed.has(hash)) return;
    if ((row.retryAt ?? 0) > Date.now()) return;
    let url: string | undefined;
    try {
      // Recheck the public draft or signed source after reading potentially large local files.
      // A retry can outlive a capture setting or an audience change.
      const videoAllowed = async () => !!options.settings && (await activeVideoRefs(
        db, options.settings, await db.getAllFromIndex('mediaRefs', 'sha256', hash),
      )).length > 0;
      if (row.capturedVideo && !await videoAllowed()) return;
      // An earlier PUT can have succeeded even when its response or local receipt was lost.
      const copy = await findCopy(db, file, server, options.fetcher);
      url = copy.url;
      // Some servers accept uploads but reject HEAD. Keep their existing receipt until a check confirms removal.
      if (!url && !copy.missing && file.copies.includes(server))
        url = file.copyUrls?.[server] ?? new URL('/' + hash, server).href;
      if (!url) {
        if (file.copies.includes(server) && copy.missing) {
          const tx = db.transaction('mediaFiles', 'readwrite');
          const current = await tx.store.get(hash);
          if (current) {
            const copyUrls = { ...current.copyUrls };
            delete copyUrls[server];
            await tx.store.put({ ...current, copies: current.copies.filter(s => s !== server), copyUrls });
          }
          await tx.done;
        }
        const bytes = await readMediaFile(blocks, file);
        const auth = await options.authorize(hash, server);
        if (row.capturedVideo && !await videoAllowed()) return;
        options.signal.throwIfAborted();
        url = await putBlossom(server, hash, bytes, file.mime, auth, options.fetcher);
        if (publicMediaURL(server) && !publicCopyURL(url))
          throw Error('The media backup server returned an unusable public link.');
      }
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
    url ??= new URL('/' + hash, server).href;
    const tx = db.transaction(['mediaFiles', 'blossomOutbox'], 'readwrite');
    const current = await tx.objectStore('mediaFiles').get(hash);
    if (current)
      await tx.objectStore('mediaFiles').put(withBlossomCopy(current, server, url));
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
