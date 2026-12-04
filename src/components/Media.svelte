<script lang="ts">
  import { SimplePool } from 'nostr-tools/pool';
  import { verifyEvent } from 'nostr-tools/pure';
  import { getExtension, getServersFromServerListEvent } from 'nostr-tools/nipb7';
  import type { Archive, BlossomDelivery, MediaFile, MediaReference } from '../types.ts';
  import { errorMessage } from '../types.ts';
  import { openArchive, readCooldown } from '../archive.ts';
  import { accountFetch, backupMedia, checkMediaSource, mediaSourceURL, openMediaBlocks, readMediaFile, reconcileMediaRefs } from '../media-files.ts';
  import { httpsURL, mediaServers } from '../media-refs.ts';
  import { shareableMediaHashes } from '../legacy-x.ts';
  import { activeVideoRefs } from '../capture-videos.ts';
  import { accountRecord } from '../account-storage.ts';
  import { api, downloadBlob, notice, send } from '../ui.ts';
  import { page } from './page.svelte.ts';
  import { form } from './settings.svelte.ts';

  // Saves the settings form when a media setting is finished. The page shows errors.
  let { save }: { save: () => Promise<void> } = $props();
  const saveField = () => void save().catch(() => {});

  interface Snapshot {
    files: MediaFile[];
    refs: MediaReference[];
    shareable: Set<string>;
    deliveries: BlossomDelivery[];
    retryAt: Record<string, number>;
  }
  const empty = (): Snapshot => ({ files: [], refs: [], shareable: new Set(), deliveries: [], retryAt: {} });

  let snapshot = $state<Snapshot>(empty());
  let busy = $state(false);
  let progress = $state('');
  let visibleRows = $state(30);
  let controller: AbortController | undefined;
  let checking = $state('');
  let checkController: AbortController | undefined;
  let loadId = 0;

  const conf = $derived(page.status?.conf);
  const unlocked = $derived(!!page.status?.unlocked);
  const open = $derived(page.section === 'media');

  // A different profile cancels a running backup and starts from an empty list.
  let owner = '';
  $effect(() => {
    const pubkey = conf?.pubkey ?? '';
    if (pubkey === owner) return;
    owner = pubkey;
    controller?.abort();
    checkController?.abort();
    checking = '';
    loadId++;
    snapshot = empty();
    visibleRows = 30;
  });
  // Re-read media with each status refresh while the panel is open.
  $effect(() => {
    if (!open || !page.status) return;
    load().catch((e) => notice(e.message));
  });

  async function load() {
    const id = ++loadId;
    const current = conf;
    if (!current?.pubkey) return;
    const db = await openArchive(current.archiveName);
    try {
      const tx = db.transaction(['mediaFiles', 'mediaRefs', 'blossomOutbox', 'meta']);
      const [files, refs, deliveries, retries] = await Promise.all([
        tx.objectStore('mediaFiles').getAll(),
        tx.objectStore('mediaRefs').getAll(),
        tx.objectStore('blossomOutbox').getAll(),
        Promise.all(mediaServers(current).map(async server =>
          [server, Number(await tx.objectStore('meta').get(['blossomRetry', server])) || 0] as const)),
      ]);
      await reconcileMediaRefs(db, refs, files);
      const shareable = await shareableMediaHashes(db, refs);
      for (const ref of await activeVideoRefs(db, current, refs)) if (ref.sha256) shareable.add(ref.sha256);
      if (id === loadId && conf?.pubkey === current.pubkey) snapshot = { files, refs, shareable, deliveries, retryAt: Object.fromEntries(retries) };
    } finally {
      db.close();
    }
  }

  const pending = $derived(snapshot.refs.filter((r) => !r.sha256).length);
  const filesByHash = $derived(new Map(snapshot.files.map(file => [file.sha256, file])));
  const servers = $derived(conf ? mediaServers(conf) : []);
  const deliveriesByHash = $derived.by(() => {
    const rows = new Map<string, BlossomDelivery[]>();
    for (const delivery of snapshot.deliveries) {
      if (!servers.includes(delivery.server)) continue;
      const group = rows.get(delivery.hash) ?? [];
      group.push(delivery);
      rows.set(delivery.hash, group);
    }
    return rows;
  });
  function deliveryStatus(row: BlossomDelivery) {
    const retry = Math.max(snapshot.retryAt[row.server] ?? 0, row.retryAt ?? 0);
    const action = row.attempts ? 'Retry queued' : 'Waiting to check for a copy';
    return [action + ' on ' + new URL(row.server).host, row.error,
      retry > Date.now() ? 'Retry after ' + new Date(retry).toLocaleString() : '',
      !unlocked ? 'Unlock to resume' : ''].filter(Boolean).join(' · ');
  }
  const serverRows = $derived(
    servers.map((server) => {
      const queued = snapshot.deliveries.filter(row => row.server === server && !filesByHash.get(row.hash)?.copies.includes(server));
      const retry = queued.filter((row) => row.retryAt).sort((a, b) => a.retryAt! - b.retryAt!)[0];
      const stored = new Set(snapshot.files.filter(file => file.copies.includes(server)).map(file => file.sha256));
      for (const ref of snapshot.refs) {
        if (ref.expected && !filesByHash.has(ref.expected) && ref.sourceCheck?.server === server) stored.add(ref.expected);
      }
      const until = Math.max(snapshot.retryAt[server] ?? 0, retry?.retryAt ?? 0);
      return [new URL(server).host, stored.size + ' saved',
        queued.length ? queued.length + ' to check' : '',
        queued.length && until > Date.now() ? 'Retry after ' + new Date(until).toLocaleString() : '',
        retry?.error].filter(Boolean).join(' · ');
    }),
  );
  // A blocked download can be retried once the user lets the extension reach that site.
  const accessOrigin = (ref: MediaReference) =>
    ref.status === 'unavailable' && api.permissions && /fetch|network|load failed/i.test(ref.error ?? '')
      ? httpsURL(ref.url)?.origin
      : undefined;

  async function downloadLocal(hash: string) {
    const db = await openArchive(conf!.archiveName);
    const store = openMediaBlocks(db);
    try {
      const file = await db.get('mediaFiles', hash);
      if (!file) throw Error('Local media file is missing.');
      const bytes = await readMediaFile(store, file);
      downloadBlob(
        new Blob([bytes as Uint8Array<ArrayBuffer>], { type: file.mime }),
        file.sha256 + (getExtension(file.mime) || '.bin'),
      );
    } finally {
      store.close();
      db.close();
    }
  }

  async function checkSource(ref: MediaReference, url: string) {
    if (checking || !conf) return;
    checking = url;
    const destinations = servers;
    const check = new AbortController();
    checkController = check;
    try {
      const db = await openArchive(conf.archiveName);
      try { await checkMediaSource(db, ref, url, destinations, check.signal); } finally { db.close(); }
      await load();
    } finally {
      if (checkController === check) checking = '';
    }
  }

  async function syncFile(hash?: string) {
    if (busy || !conf) return;
    busy = true;
    try {
      const count = await send('syncBlossom', { account: conf.pubkey, hash });
      notice(count ? 'Media sync queued.' : 'No saved public media to sync.');
      await load();
    } finally { busy = false; }
  }

  // Look up the author's advertised mirrors once, only after a hash-addressed read misses.
  async function discoverServers(db: Archive, relays: string[], pubkey: string) {
    const available = [];
    for (const url of relays) if (!(((await readCooldown(db, url)) ?? 0) > Date.now())) available.push(url);
    if (!available.length) return [];
    const pool = new SimplePool();
    try {
      const events = await pool.querySync(available, { kinds: [10063], authors: [pubkey], limit: 1 }, { maxWait: 4000 });
      const latest = events
        .filter((e) => e.kind === 10063 && e.pubkey === pubkey && verifyEvent(e))
        .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))[0];
      return latest
        ? getServersFromServerListEvent(latest)
            .filter((u) => httpsURL(u.href))
            .map((u) => u.origin)
        : [];
    } finally {
      pool.destroy();
    }
  }

  async function runMedia(only?: MediaReference) {
    if (busy || !conf) return;
    const settings = conf;
    const { relays, pubkey, blossomServer: server, mediaMiB, archiveName } = settings;
    controller = new AbortController();
    const signal = controller.signal;
    busy = true;
    try {
      await navigator.locks.request('nostr-backup-media', { ifAvailable: true }, async (lock) => {
        if (!lock) throw Error('Media backup is running in another tab.');
        const stored = await accountRecord('settings');
        if (!pubkey || stored?.pubkey !== pubkey) throw Error('The active profile changed.');
        const db = await openArchive(archiveName);
        let found: Promise<string[]> | undefined;
        try {
          const result = await backupMedia(db, {
            include: only ? ref => ref.eventId === only.eventId && ref.url === only.url : undefined,
            server,
            servers: mediaServers(settings),
            fetcher: accountFetch(signal),
            signal,
            maxMiB: mediaMiB,
            resolveServers: () => (found ??= discoverServers(db, relays, pubkey)),
            progress: (done, total) => {
              signal.throwIfAborted();
              progress = 'Backing up ' + (done + 1) + ' of ' + total + '…';
            },
          });
          notice(`Media backup finished. ${result.saved} saved, ${result.unavailable} unavailable.`);
        } finally {
          db.close();
        }
      });
    } finally {
      busy = false;
      progress = '';
      await load();
    }
  }
  const run = (action: () => Promise<unknown>) => () => {
    action().catch((e) => notice(errorMessage(e)));
  };
</script>

<h2>Media</h2>
<section>
  <h3>Photo and video settings</h3>
  <label
    >Maximum download per file (MiB)<input
      id="mediaMiB"
      type="number"
      min="1"
      max="1024"
      required
      bind:value={form.mediaMiB}
      onchange={saveField}
    /></label
  >
  <label
    >Media backup servers <small>(one per line)</small>
    <textarea
      id="blossomServer"
      rows="3"
      placeholder="https://blossom.band"
      spellcheck="false"
      bind:value={form.blossomServers}
      onchange={saveField}
    ></textarea></label
  >
  <p class="hint">
    Files are saved on this device. These servers store extra copies of public files.
    <small>They use the <a href="https://github.com/hzrd149/blossom" target="_blank" rel="noopener noreferrer">Blossom standard</a>.</small>
  </p>
</section>

<section>
  <h3>Local backup</h3>
  <p>Save files linked from your archived posts. Keep this page open while the backup runs.</p>
  <div class="stats">
    <div><strong id="savedFiles">{snapshot.files.length}</strong>Local files</div>
    <div><strong id="posterRefs">{snapshot.refs.filter((r) => r.poster).length}</strong>Video previews</div>
    <div><strong id="missingRefs">{snapshot.refs.filter((r) => r.status === 'unavailable').length}</strong>Unavailable</div>
  </div>
  <button id="backupMedia" disabled={busy || !pending} onclick={run(runMedia)}>Back up media</button>
  <p id="mediaProgress" role="status">{progress}</p>
</section>
<section>
  <h3>Blossom copies</h3>
  <p id="uploadHint">Sync checks each server and uploads only missing public files.</p>
  {#if !unlocked}<p><a href="#account">Unlock your profile</a> to sync server copies.</p>{/if}
  <ul id="blossomStatus" aria-label="Media backup server status">
    {#each serverRows as row, i (i)}<li>{row}</li>{/each}
  </ul>
  <button
    id="uploadMedia"
    class="secondary"
    disabled={busy || !snapshot.shareable.size || !unlocked}
    onclick={run(() => syncFile())}>Sync media</button
  >
</section>
<section>
  <h3>Attachments</h3>
  <p id="mediaSummary">
    {snapshot.refs.length
      ? `${snapshot.refs.length} attachments · ${pending} without a local copy`
      : 'No media found in your archived posts.'}
  </p>
  <ul id="mediaList">
    {#each snapshot.refs.slice(0, visibleRows) as ref, i (i)}
      {@const origin = !ref.sha256 ? accessOrigin(ref) : undefined}
      {@const file = ref.sha256 ? filesByHash.get(ref.sha256) : undefined}
      {@const source = mediaSourceURL(ref, servers)}
      {@const check = ref.sourceCheck?.url === source ? ref.sourceCheck : undefined}
      {@const missing = file ? (deliveriesByHash.get(file.sha256) ?? []).filter(row => !file.copies.includes(row.server)) : []}
      <li>
        {#if file?.copies.length}
          <strong>Saved on {file.copies.map(server => new URL(server).host).join(', ')}</strong>
        {:else if check}
          <strong>{check.result}</strong>
        {/if}
        <small>{file ? ref.poster ? 'Video preview saved on this device' : 'Saved on this device' :
          ref.status === 'unavailable' ? 'Local backup failed' : 'Not downloaded to this device'}{ref.error ? ' · ' + ref.error : ''}</small>
        <small>{ref.url}</small>
        {#if check}<small>{file?.copies.length ? check.result + ' · ' : ''}Checked {new Date(check.at).toLocaleString()}</small>{/if}
        {#each missing as row}<small>{deliveryStatus(row)}</small>{/each}
        <div class="mediaActions">
          {#if file}
            {#each file.copies as server}
              {@const copy = file.copyUrls?.[server] ?? server + '/' + file.sha256}
              <a href={copy} target="_blank" rel="noopener noreferrer">Open {file.mime.startsWith('video/') ? 'video' : 'copy'} on {new URL(copy).host}</a>
            {/each}
          {/if}
          {#if source && !file?.copies.some(server => (file.copyUrls?.[server] ?? server + '/' + file.sha256) === source)}
            <a href={source} target="_blank" rel="noopener noreferrer">Open source</a>
            <button class="secondary" disabled={!!checking} onclick={run(() => checkSource(ref, source))}>{checking === source ? 'Checking…' : 'Check link'}</button>
          {/if}
          {#if file}
            <button class="secondary" onclick={run(() => downloadLocal(file.sha256))}>Download file</button>
            {#if unlocked && snapshot.shareable.has(file.sha256) && servers.some(server => !file.copies.includes(server))}
              <button class="secondary" disabled={busy} onclick={run(() => syncFile(file.sha256))}>Check and sync file</button>
            {/if}
          {:else if origin}
            <button class="secondary" disabled={busy} onclick={run(async () => {
              if (await api.permissions!.request({ origins: [origin + '/*'] })) await runMedia(ref);
            })}>Allow access to {new URL(origin).host}</button>
          {:else}
            <button class="secondary" disabled={busy} onclick={run(() => runMedia(ref))}>{ref.error ? 'Retry download' : 'Back up this file'}</button>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
  <button class="quiet" id="moreMedia" hidden={visibleRows >= snapshot.refs.length} onclick={() => (visibleRows += 30)}
    >Show more</button
  >
</section>
