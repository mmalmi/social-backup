import type { Filter } from 'nostr-tools/filter';
import { verifyEvent } from 'nostr-pubsub/verify';
import type { Event } from 'nostr-tools/pure';
import { errorMessage, type Archive, type Entry, type RelayKindFilter } from './types.ts';
import {
  HistoryCursor,
  normalizeRelayUrlKey,
  relayRetryDeadline,
  relaySource,
  SOURCE_PRIORITY_RELAY,
  RateLimitAwarePool,
  RelayRateLimitError,
  SimplePoolNostrRelayTransport,
} from 'nostr-pubsub';
import { isOwnEvent, matchesRelayKind, relayKindScope } from './model.ts';
import { compareEvents } from './reconcile.ts';
import { inventory } from './archive.ts';

interface RelayPage {
  events: Event[];
  complete: boolean;
  reason?: string;
  throttle?: RelayRateLimitError | null;
}
export interface ImportOptions {
  db: Archive;
  url: string;
  pubkey: string;
  relayKinds?: RelayKindFilter;
  save: (entries: Entry[], pubkey: string) => Promise<number>;
  enabled: () => Promise<boolean>;
}
export interface ImportResult {
  since?: number;
  until?: number;
  have?: Set<string>;
  kinds?: number[];
  report?: string;
}

export const pool = new RateLimitAwarePool();
// RelayConnection names the relay URL in transport errors; strip it where the relay is already named.
export function relayErrorMessage(url: string, error: unknown) {
  const message = errorMessage(error);
  try {
    const redundant = ` to ${normalizeRelayUrlKey(url)} `;
    return message.includes(redundant) ? message.replace(redundant, ' ') : message;
  } catch {
    return message;
  }
}
export function publish(relay: string, event: Event, connection = pool) {
  if (!verifyEvent(event)) throw Error('Could not verify who created this item.');
  return new SimplePoolNostrRelayTransport({
    pool: connection,
    getRelays: () => [relay],
    publishTimeoutMs: 8000,
  }).publish(event);
}

// Use the concrete subscription for history. A pool can synthesize aggregate
// EOSE on disconnect. Only wire EOSE may advance a durable archive cursor.
export async function readPage(
  url: string,
  filter: Filter,
  connection = pool,
  timeoutMs = 10000,
  onEvent?: (event: Event) => void,
) {
  const relay = await connection.ensureRelay(url, { connectionTimeout: Math.min(7000, timeoutMs) });
  return new Promise<RelayPage>((resolve, reject) => {
    const id = crypto.randomUUID();
    let subscription: ReturnType<typeof relay.subscribe> | undefined,
      finished = false;
    const events = new Map<string, Event>();
    const finish = (complete: boolean, reason?: string, throttle?: RelayRateLimitError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (subscription && relay.hasSubscription(id)) subscription.close();
      resolve({ events: [...events.values()], complete, reason, throttle: throttle ?? null });
    };
    const timer = setTimeout(() => finish(false, 'Relay timed out before EOSE.'), timeoutMs);
    try {
      subscription = relay.subscribe([filter], {
        id,
        onevent(event) {
          if (
            isOwnEvent(event, filter.authors?.[0] ?? '') &&
            (!filter.kinds || filter.kinds.includes(event.kind)) &&
            (!filter.ids || filter.ids.includes(event.id)) &&
            event.created_at <= (filter.until ?? Infinity) &&
            event.created_at >= (filter.since ?? 0)
          ) {
            if (!events.has(event.id)) {
              events.set(event.id, event);
              onEvent?.(event);
            }
          }
          if (events.size > (filter.limit ?? Infinity))
            finish(false, 'Relay exceeded the requested page size.');
        },
        oneose: () => finish(true),
        onclose: (reason, rateLimit) => finish(false, reason || 'Relay closed before EOSE.', rateLimit),
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

export interface OwnNotesOptions {
  urls: string[];
  pubkey: string;
  windows: { since: number; until?: number }[];
  maxWaitMs?: number;
  graceAfterFirstMs?: number;
}

/**
 * Subscribe to the account's own notes and comments across selected relays for bounded time windows.
 * Uses a dedicated temporary pool so background history syncs and idle disconnects stay independent.
 */
export async function readOwnNotes({
  urls,
  pubkey,
  windows,
  maxWaitMs = 1200,
  graceAfterFirstMs = 350,
}: OwnNotesOptions) {
  const seen = new Map<string, { event: Event; relay: string }>();
  const throttled = new Map<string, number>();
  if (!urls.length || !windows.length)
    return { events: [] as { event: Event; relay: string }[], completed: false, throttled };
  const connections = new RateLimitAwarePool();
  let completed = false,
    settled = false;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(graceTimer);
      resolve();
    };
  });
  hardTimer = setTimeout(finish, maxWaitMs);
  const queries = urls.map(async (url) => {
    for (const window of windows) {
      if (settled) return;
      const filter: Filter = {
        authors: [pubkey],
        kinds: [1, 1111],
        since: window.since,
        ...(window.until !== undefined && { until: window.until }),
        limit: 200,
      };
      try {
        const page = await readPage(url, filter, connections, maxWaitMs, (event) => {
          if (!seen.has(event.id)) seen.set(event.id, { event, relay: url });
        });
        for (const event of page.events) {
          if (!seen.has(event.id)) seen.set(event.id, { event, relay: url });
        }
        if (page.throttle) {
          const until = relayRetryDeadline(page.throttle);
          throttled.set(url, Math.max(throttled.get(url) ?? 0, until));
          return;
        }
        if (!page.complete) return;
      } catch {
        return;
      }
    }
    if (!settled) {
      completed = true;
      graceTimer ??= setTimeout(finish, graceAfterFirstMs);
    }
  });
  try {
    await Promise.race([Promise.allSettled(queries).then(finish), done]);
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(graceTimer);
    connections.destroy();
  }
  return { events: [...seen.values()], completed, throttled };
}

async function finishImport(db: Archive, key: string[], scope: string, through: number) {
  const tx = db.transaction(['cursors', 'meta'], 'readwrite');
  tx.objectStore('cursors').put({ scope, through }, key);
  tx.objectStore('meta').put(Date.now(), ['lastSyncedAt', key[1]]);
  await tx.done;
}

// Older checkpoints only cover post kinds. A different selection needs its own full pass.
async function importCheckpoint(db: Archive, key: string[], scope: string) {
  const checkpoint = await db.get('cursors', key);
  return checkpoint?.scope === scope ? checkpoint : {};
}

// Relays support inclusive kind lists. Exclusions are applied after reading the wire page.
function authorFilter(pubkey: string, relayKinds?: RelayKindFilter): Filter {
  return { authors: [pubkey], ...(relayKinds?.mode === 'include' && { kinds: relayKinds.kinds }) };
}

export async function importWithNegentropy({
  db,
  url,
  pubkey,
  relayKinds,
  save,
  enabled,
}: ImportOptions): Promise<ImportResult> {
  const key = [pubkey, url];
  const scope = relayKindScope(relayKinds);
  const checkpoint = await importCheckpoint(db, key, scope);
  if (checkpoint.next) return {}; // Resume the paged fallback from its committed boundary.
  const since = Math.max(0, (checkpoint.through ?? 0) - 86400);
  const until = Math.floor(Date.now() / 1000);
  const filter = { ...authorFilter(pubkey, relayKinds), since, until };
  if (since > until) return {};
  const records = await inventory(db, since, until, filter.kinds);
  if (!records) return {};
  let diff;
  try {
    diff = await compareEvents(url, filter, records, true);
  } catch (error) {
    if (error instanceof RelayRateLimitError) throw error;
    return {};
  }
  const result = { since, until, kinds: filter.kinds, have: diff.have };
  const ids = [...diff.need];
  let imported = 0;
  for (let start = 0; start < ids.length; start += 100) {
    if (!(await enabled())) return { ...result, report: 'Import paused' };
    const candidates = ids.slice(start, start + 100);
    // Local-only IDs stay out of relay inventories, even when we already hold the event.
    const known = await Promise.all(candidates.map(id => db.getKey('events', id)));
    const batch = candidates.filter((_, i) => !known[i]);
    if (!batch.length) continue;
    const page = await readPage(url, { ...filter, ids: batch, limit: batch.length });
    const stillEnabled = await enabled();
    const accepted = page.events.filter(event => matchesRelayKind(event.kind, relayKinds));
    if (stillEnabled && accepted.length)
      imported += await save(
        accepted.map((event) => ({ event })),
        pubkey,
      );
    if (page.throttle) throw page.throttle;
    if (!stillEnabled) return { ...result, report: 'Import paused' };
    if (!page.complete || page.events.length !== batch.length) {
      return { ...result, report: `${imported} imported · Incomplete relay response, will retry` };
    }
  }
  if (!(await enabled())) return { ...result, report: 'Import paused' };
  await finishImport(db, key, scope, until);
  return { ...result, report: `Negentropy import · ${imported} new` };
}

export async function syncHistory({
  db,
  url,
  pubkey,
  relayKinds,
  save,
  read = readPage,
  now = Math.floor(Date.now() / 1000),
  pageBudget = 8,
  enabled = async () => true,
}: Omit<ImportOptions, 'enabled'> & {
  enabled?: ImportOptions['enabled'];
  read?: typeof readPage;
  now?: number;
  pageBudget?: number;
}) {
  const key = [pubkey, url];
  const scope = relayKindScope(relayKinds);
  const checkpoint = await importCheckpoint(db, key, scope);
  // Scan through the time at which this pass began. An overlap also recovers
  // events that arrived a little late on the relay. Full rescan is available.
  const started = checkpoint.started ?? now;
  const filter = {
    ...authorFilter(pubkey, relayKinds),
    limit: 100,
    until: started,
    ...(checkpoint.through ? { since: Math.max(0, checkpoint.through - 86400) } : {}),
    ...checkpoint.next,
  };
  const source = relaySource(url);
  const cursor = new HistoryCursor(url, filter, now, 1600);
  let page = cursor.beginPage();
  for (let i = 0; i < pageBudget; i++) {
    if (!(await enabled())) return 'Import paused';
    if (!page) throw Error('History cursor has no active page.');
    const result = await read(url, page.filter);
    if (!(await enabled())) return 'Import paused';
    const accepted = [];
    for (const event of result.events) {
      if (
        isOwnEvent(event, pubkey) &&
        cursor.observe(page.token, { source, priority: SOURCE_PRIORITY_RELAY, event }) &&
        matchesRelayKind(event.kind, relayKinds)
      )
        accepted.push({ event });
    }
    if (accepted.length) await save(accepted, pubkey);
    if (result.throttle) throw result.throttle;
    const { status } = cursor.finishPage(page.token, result.complete ? 'complete' : 'partial');
    if (status === 'retry') throw Error(result.reason || 'Incomplete relay page. Will retry.');
    if (status === 'limited')
      throw Error('Too many events at one timestamp. History is incomplete.');
    if (status === 'exhausted') {
      await finishImport(db, key, scope, started);
      return 'Up to date';
    }
    page = cursor.beginPage();
    if (!page) throw Error('History cursor did not advance.');
    const { until, limit } = page.filter;
    await db.put('cursors', { scope, through: checkpoint.through, started, next: { until, limit } }, key);
  }
  return 'More history queued';
}
