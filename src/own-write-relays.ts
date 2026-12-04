import { publicationRelays, RateLimitAwarePool, RELAY_LIST_KIND } from 'nostr-pubsub';
import { archiveRouter } from './archive-event-bus.ts';
import { discardHistoryBody, isHistoryKind, queueHistoryDelivery } from './event-history.ts';
import { isOwnEvent } from './model.ts';
import { readPage } from './relays.ts';
import type { Archive, Delivery, IndexPointer, Settings } from './types.ts';

// A local outbox destination. It survives worker restarts and is never passed to a socket.
const ownList = 'nostr:own-write-relays';
type Routing = Pick<Settings, 'relays' | 'useOwnWriteRelays'>;
export interface WriteRelayCache {
  sources: string[];
  nextCheck: number;
  complete: boolean;
  latest?: { id: string; created_at: number; urls: string[] };
}

export function publicationTargets(conf: Routing) {
  return conf.useOwnWriteRelays !== false && conf.relays.length ? [...conf.relays, ownList] : conf.relays;
}

export function needsOwnWriteRelays(conf: Routing, rows: Delivery[], pointer?: IndexPointer) {
  return conf.useOwnWriteRelays !== false && conf.relays.length > 0 &&
    (rows.some(row => row.relay === ownList || row.ownWrite) || pointer?.resolveOwnWriteRelays ||
     pointer?.pending.some(url => !conf.relays.includes(url)));
}

export const readWriteRelayCache = (db: Archive, owner: string) =>
  db.get('meta', ['ownWriteRelays', owner]) as Promise<WriteRelayCache | undefined>;

export function additionalWriteRelays(conf: Routing, cache?: WriteRelayCache) {
  if (conf.useOwnWriteRelays === false || !conf.relays.length) return [];
  const explicit = new Set(conf.relays.map(url => url.replace(/\/$/, '')));
  return cache?.latest?.urls.filter(url => !explicit.has(url.replace(/\/$/, ''))) ?? [];
}

// Discover only the account's own list, from selected relays and the local archive.
// A partial lookup keeps the newest verified list and retries sooner.
export async function refreshWriteRelays(db: Archive, conf: Settings) {
  const previous = await readWriteRelayCache(db, conf.pubkey);
  if (previous && previous.nextCheck > Date.now() &&
      JSON.stringify(previous.sources) === JSON.stringify(conf.relays)) return previous;
  const connections = new RateLimitAwarePool();
  const filter = { authors: [conf.pubkey], kinds: [RELAY_LIST_KIND], limit: 1 };
  const [local, replies] = await Promise.all([
    archiveRouter(db, conf.pubkey).query([filter]),
    Promise.allSettled(conf.relays.map(url => readPage(url, filter, connections))).finally(() => connections.destroy()),
  ]);
  const pages = replies.flatMap(reply => reply.status === 'fulfilled' ? [reply.value] : []);
  const candidates = [...local.events.map(row => row.event), ...pages.flatMap(page => page.events)];
  let latest = previous?.latest;
  for (const event of candidates) {
    if (event.kind !== RELAY_LIST_KIND || !isOwnEvent(event, conf.pubkey)) continue;
    if (latest && (event.created_at < latest.created_at ||
        (event.created_at === latest.created_at && event.id >= latest.id))) continue;
    const urls = publicationRelays([], conf.pubkey, event).slice(0, 12).map(url => new URL(url).href);
    latest = { id: event.id, created_at: event.created_at, urls };
  }
  const complete = pages.some(page => page.complete);
  const allComplete = replies.every(reply => reply.status === 'fulfilled' && reply.value.complete);
  const cache = { latest, complete, sources: conf.relays, nextCheck: Date.now() + (allComplete ? 86400000 : 300000) };
  await db.put('meta', cache, ['ownWriteRelays', conf.pubkey]);
  return cache;
}

// Commit real per-relay rows before acknowledging the routing work. A newer profile
// or follow list can replace an older pending edition while discovery is in flight.
export async function resolveWriteTargets(db: Archive, owner: string, pending: Delivery[], urls: string[]) {
  const tx = db.transaction(['outbox', 'events', 'meta', 'heldEvents', 'mediaRefs'], 'readwrite');
  const outbox = tx.objectStore('outbox');
  for (const { id } of pending.filter(row => row.relay === ownList)) {
    const row = await outbox.get([id, ownList]);
    if (!row) continue;
    const event = urls.length ? await tx.objectStore('events').get(id) : undefined;
    if (event?.pubkey === owner && !await tx.objectStore('heldEvents').getKey(id)) {
      for (const relay of urls) {
        const existing = await outbox.get([id, relay]);
        if (existing) {
          if (!existing.ownWrite) await outbox.put({ ...existing, ownWrite: true }, [id, relay]);
          continue;
        }
        const target = { ...row, relay, ownWrite: true };
        if (isHistoryKind(event.kind)) await queueHistoryDelivery(tx, event, target);
        else await outbox.put(target, [id, relay]);
      }
    }
    await outbox.delete([id, ownList]);
    if (row.historySlot && await tx.objectStore('meta').get(['expiredHistory', id])) await discardHistoryBody(tx, id);
  }
  const pointer = await tx.objectStore('meta').get('indexPointer') as IndexPointer | undefined;
  if (pointer?.event.pubkey === owner && pointer.resolveOwnWriteRelays) {
    delete pointer.resolveOwnWriteRelays;
    pointer.pending = [...new Set([...pointer.pending,
      ...urls.filter(url => !pointer.acknowledged.includes(url))])];
    await tx.objectStore('meta').put(pointer, 'indexPointer');
  }
  await tx.done;
}
