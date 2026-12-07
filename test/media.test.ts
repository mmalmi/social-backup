import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { sha256 } from '@hashtree/core';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { unzipSync, strFromU8 } from 'fflate';
import { append, dump, openArchive, saveSocialCaptures, stagePosts } from '../src/archive.ts';
import { backupMedia, checkMediaSource, openMediaBlocks, readMediaFile, putBlossom, reconcileMediaRefs, storeDownloadedFile } from '../src/media-files.ts';
import { mediaReferences, publicMediaURL } from '../src/media-refs.ts';
import { deliverBlossom, queueBlossom } from '../src/blossom-sync.ts';
import { shareableMediaHashes } from '../src/legacy-x.ts';
import { hex } from '../src/model.ts';
import { readyCaptureEntry } from '../src/capture-media.ts';
import { validateSocialPost } from '../src/social.ts';
import { readFile } from 'node:fs/promises';

const key = generateSecretKey(),
  pubkey = getPublicKey(key);
const event = (content: string, tags: string[][] = [], kind = 1) =>
  finalizeEvent({ content, tags, kind, created_at: 5 }, key);
const photo = 'https://old.example/image.jpg';
const body = new Uint8Array(2 * 1024 * 1024 + 23).map((_, i) => i % 251);
const digest = hex(await sha256(body));
const imeta = ['imeta', 'url ' + photo, 'm image/jpeg', 'x ' + digest];
test('a draft keeps an uploader’s URL verbatim and checks only the headers of an extensionless mirror', async () => {
  const db = await openArchive(crypto.randomUUID());
  const source = 'https://pbs.twimg.com/media/sample?format=png';
  const post = { author: 'alice', id: '123', time: 1234, text: source, posters: [source], visibility: 'public' as const };
  const server = 'https://blossom.band', mirror = 'https://mirror.example';
  const bare = 'https://media.example/files/' + digest;
  const cdn = 'https://npub1example.blossom.band/' + digest + '.jpeg?version=2';
  try {
    await stagePosts(db, [post]);
    await db.put('xMedia', { hash: digest, server, url: cdn }, source);
    await db.put('mediaFiles', {
      sha256: digest, size: body.length, mime: 'image/jpeg', blocks: [], cid: { hash: digest, key: '' },
      copies: [server, mirror], copyUrls: { [server]: server + '/' + digest, [mirror]: bare },
    });
    const sign = () => readyCaptureEntry(db, post, [server, mirror], key, new Map(), pubkey);
    assert.equal(await sign(), undefined);
    let checks = 0;
    const run = () => deliverBlossom(db, [server, mirror], {
      captureHandle: 'alice', signal: new AbortController().signal,
      authorize: async () => { throw Error('Already uploaded'); },
      fetcher: async (url, init) => {
        assert.equal(url, bare + '.jpg');
        assert.equal(init?.method, 'HEAD');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.equal(init.redirect, 'error');
        checks++;
        return new Response(null, { headers: { 'content-length': String(checks === 1 ? 0 : body.length) } });
      },
    });
    await queueBlossom(db, [digest], [server, mirror], { forPost: true });
    await run();
    assert.deepEqual((await sign())?.event.tags.filter(tag => tag[0] === 'imeta'),
      [['imeta', 'url ' + cdn, 'x ' + digest]]);
    assert.match((await db.get('blossomOutbox', [digest, mirror]))?.error ?? '', /headers/);
    await queueBlossom(db, [digest], [mirror], { forPost: true, check: true });
    await run();
    const entry = await sign();
    assert.equal(entry?.event.content, cdn);
    assert.deepEqual(entry.posters, [cdn]);
    assert.deepEqual(entry.event.tags.filter(tag => tag[0] === 'imeta'),
      [['imeta', 'url ' + cdn, 'x ' + digest, 'fallback ' + bare + '.jpg']]);
    assert.equal(await db.count('blossomOutbox'), 0);
    await queueBlossom(db, [digest], [server, mirror], { forPost: true });
    await run();
    assert.equal(checks, 2);
  } finally { db.close(); }
});
test('X image uploads recheck the public draft and cancel an active request when it becomes private', async () => {
  const db = await openArchive(crypto.randomUUID()), blocks = openMediaBlocks(db);
  const server = 'https://backup.example', source = 'https://pbs.twimg.com/media/photo';
  const post = { author: 'alice', id: '123', time: 1234, visibility: 'public' as const, text: source };
  const controller = new AbortController();
  try {
    await storeDownloadedFile(db, blocks, { bytes: body, hash: digest, mime: 'image/jpeg' });
    await db.put('xMedia', { server, hash: digest }, source);
    await stagePosts(db, [post]);
    await queueBlossom(db, [digest], [server], { forPost: true });

    let signatures = 0, requests = 0;
    await deliverBlossom(db, [server], {
      captureHandle: post.author, signal: controller.signal,
      authorize: async () => {
        signatures++;
        await stagePosts(db, [{ ...post, visibility: 'unknown' }]);
        return event('upload');
      },
      fetcher: async () => { requests++; return new Response(); },
    });
    assert.equal(signatures, 1);
    assert.equal(requests, 0);

    await stagePosts(db, [post]);
    let activeRequestAborted = false;
    await assert.rejects(deliverBlossom(db, [server], {
      captureHandle: post.author, signal: controller.signal, authorize: async () => event('upload'),
      fetcher: async (_url, init) => {
        requests++;
        assert.equal(init?.method, 'PUT');
        await stagePosts(db, [{ ...post, visibility: 'private' }], () => controller.abort());
        activeRequestAborted = init.signal?.aborted === true;
        init.signal?.throwIfAborted();
        return new Response();
      },
    }), { name: 'AbortError' });
    assert.equal(requests, 1);
    assert.equal(activeRequestAborted, true);
    assert.equal((await db.get('blossomOutbox', [digest, server]))?.attempts, 0);
    assert.deepEqual((await db.get('mediaFiles', digest))?.copies, []);
    let repeated = false;
    await stagePosts(db, [{ ...post, visibility: 'private' }], () => { repeated = true; });
    assert.equal(repeated, false);
  } finally { blocks.close(); db.close(); }
});
test('public receipts exclude local destinations and a configured private mirror retains its own receipt', async () => {
  const server = 'https://backup.example', local = 'https://storage.local', auth = event('upload');
  for (const origin of ['https://localhost.', 'https://printer', local, 'https://nas.home.arpa',
    'https://127.1', 'https://10.1.2.3', 'https://172.31.0.1', 'https://192.168.1.1',
    'https://169.254.1.2', 'https://[fd00::1]', 'https://[fe80::1]', 'https://[::ffff:7f00:1]']) {
    const url = origin + '/' + digest + '.jpg';
    assert.equal(publicMediaURL(url), false, origin);
    await assert.rejects(putBlossom(server, digest, body, 'image/jpeg', auth, async () =>
      Response.json({ url, sha256: digest, size: body.length })), /mismatched file/);
  }
  const url = local + '/' + digest + '.jpg';
  assert.equal(await putBlossom(local, digest, body, 'image/jpeg', auth, async () =>
    Response.json({ url, sha256: digest, size: body.length })), url);
  assert.equal(publicMediaURL('https://[2606:4700:4700::1111]/'), true);
});
test('restoring an archived local receipt requires that mirror in settings', async () => {
  const db = await openArchive(crypto.randomUUID()), server = 'https://storage.local', url = server + '/' + digest + '.jpg';
  const note = event(url);
  try {
    await append(db, [{ event: note }], pubkey);
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      calls.push(String(input));
      assert.equal(init?.redirect, 'error');
      return new Response(body, { headers: { 'content-type': 'image/jpeg' } });
    };
    assert.equal((await backupMedia(db, { fetcher })).saved, 0);
    assert.deepEqual(calls, []);
    assert.equal((await backupMedia(db, { servers: [server], fetcher })).saved, 1);
    assert.deepEqual(calls, [url]);
    assert.equal((await db.get('mediaFiles', digest))?.copyUrls?.[server], url);
  } finally { db.close(); }
});
test('a generic HEAD copy gets an uploader-specific receipt and reuses it after restart without a download', async () => {
  const name = crypto.randomUUID(), server = 'https://blossom.band';
  const source = 'https://pbs.twimg.com/media/photo';
  const post = { id: '222', author: 'alice', time: 1234, visibility: 'public' as const, text: source };
  const generic = server + '/' + digest, receipt = 'https://npub1example.blossom.band/' + digest + '.jpg';
  let db = await openArchive(name), uploads = 0;
  const queue = (check = false) => queueBlossom(db, [digest], [server], { forPost: true, check });
  const sign = () => readyCaptureEntry(db, post, [server], key, new Map(), pubkey);
  const deliver = () => deliverBlossom(db, [server], {
    captureHandle: 'alice', signal: new AbortController().signal, authorize: async () => event('upload'),
    fetcher: async (url, init) => {
      assert.equal(init?.method, 'PUT');
      assert.equal(url, server + '/upload');
      uploads++;
      return Response.json({ url: receipt, sha256: digest, size: body.length });
    },
  });
  try {
    await append(db, [{ event: event(photo, [imeta]) }], pubkey);
    await backupMedia(db, { fetcher: async () => new Response(body, { headers: { 'Content-Type': 'image/jpeg' } }) });
    const file = (await db.get('mediaFiles', digest))!;
    // Older versions could also save a local address as a public post URL.
    await db.put('mediaFiles', { ...file, copies: [server], copyUrls: { [server]: generic },
      postUrls: { [server]: 'https://storage.local/' + digest + '.jpg' } });
    await db.put('xMedia', { hash: digest, server, url: generic }, source);
    await stagePosts(db, [post]);
    await queue(); await deliver();
    assert.equal((await sign())?.event.content, receipt);
    db.close(); db = await openArchive(name);
    await queue(); await deliver();
    assert.equal((await sign())?.event.content, receipt);
    assert.equal(uploads, 1);
  } finally { db.close(); }
});
test('video drafts retry temporary errors, respect the size limit, and recheck visibility before upload', async () => {
  const db = await openArchive(crypto.randomUUID());
  const url = 'https://video.twimg.com/ext_tw_video/123/movie.mp4';
  const post = { author: 'alice', id: '123', time: 1234, visibility: 'public' as const, text: url, videos: [url] };
  const server = 'https://backup.example';
  const ready = () => readyCaptureEntry(db, post, [server], key, new Map(), pubkey);
  const ref = () => db.get('mediaRefs', ['x:123', url]);
  try {
    await stagePosts(db, [post]);
    await backupMedia(db, { fetcher: async () => new Response(null, { status: 503 }) });
    assert.ok((await ref())!.retryAt! > Date.now());
    assert.equal(await ready(), undefined);
    await backupMedia(db, { maxMiB: 1, fetcher: async () => new Response(body, { headers: { 'content-type': 'video/mp4' } }) });
    assert.match((await ref())!.error!, /1 MiB file limit/);
    assert.equal((await ready())?.event.content, url);
    await backupMedia(db, { fetcher: async () => new Response('#EXTM3U', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }) });
    assert.equal(await db.count('mediaFiles'), 0);

    await backupMedia(db, { fetcher: async () => new Response(await readFile('test/fixtures/clip.mp4'), { headers: { 'content-type': 'video/mp4' } }) });
    const hash = (await ref())!.sha256!;
    assert.equal(await ready(), undefined);
    const settings = { pubkey, handle: 'alice', capture: true, relaySync: false, relays: [] };
    await queueBlossom(db, [hash], [server], { capturedVideo: true });
    let uploads = 0, signatures = 0;
    const delivery = {
      settings,
      signal: new AbortController().signal,
      fetcher: async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        uploads++; return new Response(null, { status: 500 });
      },
      authorize: async () => {
        signatures++;
        await stagePosts(db, [{ ...post, visibility: 'private' }]);
        return event('upload');
      },
    };
    await deliverBlossom(db, [server], { ...delivery, settings: { ...settings, capture: false } });
    assert.equal(signatures, 0);
    await deliverBlossom(db, [server], delivery);
    assert.equal(signatures, 1);
    assert.equal(uploads, 0);
    assert.equal((await ref())?.videoCapture, undefined);
  } finally { db.close(); }
});
test('social video drafts keep videoCapture on transient unknown recaptures and reject invalid video URLs', async () => {
  const db = await openArchive(crypto.randomUUID());
  const video = 'https://scontent.xx.fbcdn.net/v/clip.mp4';
  const base = {
    source: 'facebook' as const, author: 'alice', id: '400',
    url: 'https://www.facebook.com/alice/posts/400', time: 1234,
    text: 'Clip', media: [video], videos: [video], visibility: 'public' as const,
  };
  try {
    validateSocialPost(base, 'facebook', 'alice');
    assert.throws(() => validateSocialPost({ ...base, videos: ['https://evil.example/clip.mp4'] }, 'facebook', 'alice'), /Invalid attachment/);
    assert.throws(() => validateSocialPost({ ...base, videos: ['https://scontent.xx.fbcdn.net/v/clip.m3u8'] }, 'facebook', 'alice'), /Invalid attachment/);
    await saveSocialCaptures(db, [base]);
    await saveSocialCaptures(db, [{ ...base, visibility: 'unknown', videos: undefined }]);
    assert.deepEqual((await db.get('mediaRefs', ['facebook:400', video]))?.videoCapture, { network: 'facebook', author: 'alice' });
    await saveSocialCaptures(db, [{ ...base, visibility: 'private', videos: undefined }]);
    assert.equal((await db.get('mediaRefs', ['facebook:400', video]))?.videoCapture, undefined);
  } finally { db.close(); }
});
test('upgrading version 2 discovers existing media and preserves the signed event', async () => {
  const name = crypto.randomUUID(),
    note = event(photo, [imeta]);
  const old = await openDB(name, 2, {
    upgrade(db) {
      for (const store of ['blocks', 'meta', 'events', 'drafts', 'sources', 'outbox', 'cursors'])
        db.createObjectStore(store);
    },
  });
  await old.put('events', JSON.parse(JSON.stringify(note)), note.id);
  old.close();
  const db = await openArchive(name);
  assert.equal((await db.getAll('mediaRefs'))[0].expected, digest);
  assert.equal((await db.get('events', note.id))?.sig, note.sig);
  db.close();
});
test('a failed original falls back to Blossom, survives reopen and restores a multi-block file offline', async () => {
  const name = crypto.randomUUID();
  let db = await openArchive(name);
  const note = event(photo, [imeta]);
  await append(db, [{ event: note }], pubkey);
  const attempts: string[] = [];
  const server = 'https://mirror.example';
  const fetcher: typeof fetch = async (url, init) => {
    attempts.push(String(url));
    assert.equal(init?.cache, 'force-cache');
    assert.equal(init?.credentials, 'omit');
    return url === photo
      ? new Response('wrong')
      : new Response(body, { headers: { 'Content-Type': 'image/jpeg' } });
  };
  assert.deepEqual(await backupMedia(db, { fetcher, resolveServers: async () => [server] }), {
    saved: 1,
    unavailable: 0,
  });
  assert.deepEqual(attempts, [photo, server + '/' + digest]);
  db.close();
  db = await openArchive(name);
  const other = event('blossom:' + digest + '.jpg?xs=other.example');
  await append(db, [{ event: other }, { event: event('same URL ' + photo) }], pubkey);
  assert.equal((await db.get('mediaRefs', [other.id, 'blossom:' + digest + '.jpg?xs=other.example']))?.sha256, digest);
  let attempted = false;
  assert.deepEqual(
    await backupMedia(db, {
      fetcher: async () => {
        attempted = true;
        throw Error('offline');
      },
    }),
    { saved: 1, unavailable: 0 },
  );
  assert.equal(attempted, false);
  const zip = unzipSync(await dump(db, pubkey));
  const { files, references } = JSON.parse(strFromU8(zip['media.json']));
  assert.equal(files.length, 1);
  assert.equal(references.length, 3);
  assert.ok(files[0].blocks.length > 1);
  assert.deepEqual(
    await readMediaFile({ get: async (hash) => zip['blocks/' + hex(hash)] }, files[0]),
    body,
  );
  assert.equal(JSON.parse(strFromU8(zip['manifest.json'])).mediaFiles, 1);
  assert.equal((await db.get('events', note.id))?.sig, note.sig);
  const auth = finalizeEvent({ content: '', kind: 24242, created_at: 7, tags: [] }, key);
  const authorize = async (hash: string, target: string) => {
    assert.equal(hash, digest);
    assert.equal(target, server);
    return auth;
  };
  await assert.rejects(
    putBlossom(server, digest, body, 'image/png', await authorize(digest,server), async () => Response.json({ sha256: 'wrong' })),
    /mismatched file/,
  );
  assert.deepEqual((await db.get('mediaFiles', digest))?.copies, []);
  const wrongHash = '0'.repeat(64);
  for (const descriptor of [
    { url: server + '/' + wrongHash + '.png', sha256: digest, size: body.length },
    { url: server + '/' + digest + '.png', sha256: wrongHash, size: body.length },
    { url: server + '/not-a-hash.png', sha256: digest, size: body.length },
    { url: server + '/' + digest + '.png', sha256: digest, size: 0 },
    { url: server + '/' + digest + '.png', sha256: digest, size: -1 },
    { url: server + '/' + digest + '.png', sha256: digest, size: 'bad' },
  ]) {
    await assert.rejects(putBlossom(server, digest, body, 'image/png', auth, async () => Response.json(descriptor)),
      /mismatched file/);
  }
  const processedHash = 'a'.repeat(64);
  assert.equal(
    await putBlossom(server, digest, body, 'video/mp4', auth, async () =>
      Response.json({ url: server + '/' + digest + '.mp4', sha256: digest, size: body.length + 11 })),
    server + '/' + digest + '.mp4',
  );
  assert.equal(
    await putBlossom(server, digest, body, 'video/mp4', auth, async () =>
      Response.json({ url: server + '/' + processedHash + '.mp4', sha256: processedHash.toUpperCase(), size: 12345 })),
    server + '/' + processedHash + '.mp4',
  );
  const uploaded = await putBlossom(server, digest, body, 'image/png', await authorize(digest,server), async (url, init) => {
    assert.equal(url, server + '/upload');
    assert.deepEqual(init?.body, body);
    assert.match(new Headers(init?.headers).get('Authorization') ?? '', /^Nostr /);
    return Response.json({ sha256: digest, size: body.length, url: server + '/' + digest });
  });
  assert.equal(uploaded, server + '/' + digest);
  db.close();
});
test('missing media retries, hash mismatch and streamed size limit leave no saved file', async () => {
  const db = await openArchive(crypto.randomUUID());
  await append(db, [{ event: event(photo, [imeta]) }], pubkey);
  for (const fetcher of [
    async () => new Response('404', { status: 404 }),
    async () => new Response('wrong'),
    async () => new Response(body),
  ]) {
    assert.equal((await backupMedia(db, { maxMiB: 1, fetcher })).unavailable, 1);
    assert.equal(await db.count('mediaFiles'), 0);
  }
  assert.match((await db.getAll('mediaRefs'))[0].error ?? '', /limit/);
  assert.equal((await backupMedia(db, { fetcher: async () => new Response(body) })).saved, 1);
  db.close();
});
test('discovers file metadata, rejects contradictory hashes, and labels X posters', () => {
  const hashed = 'https://example.com/' + digest;
  assert.equal(
    mediaReferences(event(hashed, [['imeta', 'url ' + hashed, 'x ' + 'f'.repeat(64)]]))[0]
      .invalidHash,
    true,
  );
  assert.equal(
    mediaReferences(
      event(
        '',
        [
          ['url', photo],
          ['x', digest],
        ],
        1063,
      ),
    )[0].expected,
    digest,
  );
  const refs = mediaReferences(
    event('https://pbs.twimg.com/ext_tw_video_thumb/12/a.jpg https://example.com/article'),
  );
  assert.equal(refs.length, 1);
  assert.equal(refs[0].poster, true);
  assert.deepEqual(
    mediaReferences(event('https://user:pw@example.com/img.png https://example.com/article')),
    [],
  );
});

test('Blossom sync recovers missing public and loopback copies from local Hashtree across restart', async () => {
  const name = crypto.randomUUID(),
    remote = 'https://mirror.example',
    local = 'http://127.0.0.1:8081';
  const servers = [remote, local];
  let db = await openArchive(name);
  const note = event(photo, [imeta]);
  await append(db, [{ event: note }], pubkey);
  await backupMedia(db, {
    fetcher: async () => new Response(body, { headers: { 'content-type': 'image/jpeg' } }),
  });
  const allowed = await shareableMediaHashes(db);
  assert.deepEqual([...allowed], [digest]);
  assert.equal(await queueBlossom(db, allowed, servers, { check: true }), 2);
  const missing = new Set(servers),
    writes: string[] = [],
    checks: string[] = [];
  let offline = true;
  const fetcher: typeof fetch = async (url, init) => {
    const server = new URL(String(url)).origin;
    if (init?.method === 'HEAD') {
      checks.push(server);
      if (server === remote && offline) return new Response(null, { status: 503 });
      return new Response(null, { status: missing.has(server) ? 404 : 200 });
    }
    assert.equal(init?.method, 'PUT');
    assert.deepEqual(init.body, body);
    writes.push(server);
    missing.delete(server);
    return Response.json({
      sha256: digest,
      size: body.length,
      url: server + '/' + digest + '.jpg',
    });
  };
  const opts = {
    signal: new AbortController().signal,
    fetcher,
    authorize: async () => event('upload'),
  };
  try {
    await deliverBlossom(db, servers, opts);
    assert.deepEqual(writes, [local]);
    const failed = await db.get('blossomOutbox', [digest, remote]);
    assert.ok(failed?.retryAt && failed.retryAt > Date.now());
    assert.match(failed.error!, /503/);
    db.close();
    db = await openArchive(name);
    await deliverBlossom(db, servers, opts);
    assert.equal(checks.length, 2);
    offline = false;
    // Simulate the next scheduled pass after the stored deadline.
    await db.put('blossomOutbox', { ...failed, retryAt: Date.now() - 1 });
    await db.put('meta', Date.now() - 1, ['blossomRetry', remote]);
    await deliverBlossom(db, servers, opts);
    assert.deepEqual(writes, [local, remote]);
    missing.add(remote);
    await queueBlossom(db, allowed, servers, { check: true });
    await deliverBlossom(db, servers, opts);
    assert.deepEqual(writes, [local, remote, remote]);
    assert.equal(await db.count('blossomOutbox'), 0);
    const file = await db.get('mediaFiles', digest);
    assert.equal(file?.copyUrls?.[local], local + '/' + digest + '.jpg');
    assert.equal(file?.copyUrls?.[remote], remote + '/' + digest + '.jpg');
    assert.equal((await db.get('events', note.id))?.sig, note.sig);
    await db.put('heldEvents', 'x:1', note.id);
    assert.equal((await shareableMediaHashes(db)).size, 0);
    await queueBlossom(db, [digest], servers, { check: true });
    const before = checks.length;
    await deliverBlossom(db, servers, opts);
    assert.equal(checks.length, before);
  } finally {
    db.close();
  }
});

test('already uploaded media is reconciled per hash and per server without another upload', async () => {
  const db = await openArchive(crypto.randomUUID());
  const server = 'https://stored.example', second = 'https://other.example';
  const exact = server + '/' + digest + '.jpg';
  const note = event(exact);
  const signal = new AbortController().signal;
  try {
    await append(db, [{ event: note }], pubkey);
    await backupMedia(db, { fetcher: async () => new Response(body, {headers: {'Content-Type':'image/jpeg'}}) });
    const alias = event('https://example.com/alternate.jpg', [['imeta', 'url https://example.com/alternate.jpg', 'x ' + digest]]);
    await append(db, [{ event: alias }], pubkey);
    assert.equal((await db.get('mediaRefs', [alias.id, 'https://example.com/alternate.jpg']))?.status, 'saved');
    const repeatedURL = event('Previous attachment https://example.com/alternate.jpg');
    await append(db, [{event: repeatedURL}], pubkey);
    const [ref] = await db.getAllFromIndex('mediaRefs', 'url', exact);
    const old = { ...ref, status: 'pending' as const, sha256: undefined };
    await db.put('mediaRefs', old);
    await reconcileMediaRefs(db, await db.getAll('mediaRefs'), await db.getAll('mediaFiles'));
    assert.equal((await db.get('mediaRefs', [note.id, exact]))?.sha256, digest);
    assert.equal((await db.get('mediaRefs', [repeatedURL.id, 'https://example.com/alternate.jpg']))?.sha256, digest);
    await queueBlossom(db, [digest], [server, second]);
    const reads: string[] = [];
    const writes: string[] = [];
    await deliverBlossom(db, [server, second], { signal, authorize: async () => event('upload'),
      fetcher: async (input, init) => {
        const url = String(input);
        if (init?.method === 'HEAD') {
          reads.push(url);
          return new Response(null, {status: url === exact ? 200 : 404});
        }
        writes.push(url);
        return Response.json({sha256: digest, size: body.length, url: second + '/' + digest});
      },
    });
    assert.ok(reads.includes(exact));
    assert.deepEqual(writes, [second + '/upload']);
    assert.equal(await db.count('blossomOutbox'), 0);
    assert.deepEqual((await db.get('mediaFiles', digest))?.copies.sort(), [second, server].sort());
    await queueBlossom(db, [digest], [server, second], { check: true });
    const head: typeof fetch = async (url, init) => {
      assert.equal(url, exact);
      assert.equal(init?.method, 'HEAD');
      assert.equal(init.credentials, 'omit');
      return new Response(null, { headers: {'Content-Length': String(body.length)} });
    };
    await checkMediaSource(db, ref, exact, [server, second], signal, head);
    assert.equal((await db.get('mediaRefs', [note.id, exact]))?.sourceCheck?.result, 'Copy found on stored.example');
    assert.equal(await db.get('blossomOutbox', [digest, server]), undefined);
    assert.ok(await db.get('blossomOutbox', [digest, second]));
    const verifyOnly: typeof fetch = async (input, init) => {
      assert.equal(init?.method, 'HEAD');
      assert.equal(input, second + '/' + digest);
      return new Response(null);
    };
    await deliverBlossom(db, [second], { signal, authorize: async () => { throw Error('Unexpected upload'); }, fetcher: verifyOnly });
    assert.equal(await db.count('blossomOutbox'), 0);
    await queueBlossom(db, [digest], [server], { check: true });
    await deliverBlossom(db, [server], {
      signal, authorize: async () => { throw Error('Unexpected upload'); },
      fetcher: async (_url, init) => {
        assert.equal(init?.method, 'HEAD');
        return new Response(null, {status: 405});
      },
    });
    assert.equal((await db.get('mediaFiles', digest))?.copyUrls?.[server], exact);
    assert.equal(await db.count('blossomOutbox'), 0);
  } finally { db.close(); }
});

test('a checked link counts as a remote copy only on its Blossom server, and a verified download keeps its receipt', async () => {
  const db = await openArchive(crypto.randomUUID());
  const server = 'https://stored.example', other = 'https://other.example';
  const url = server + '/' + digest + '.jpg', note = event(url);
  try {
    await append(db, [{ event: note }], pubkey);
    const [ref] = await db.getAll('mediaRefs');
    const check = (servers: string[], headers: Record<string, string>) =>
      checkMediaSource(db, ref, url, servers, new AbortController().signal, async () => new Response(null, { headers }));
    const read = () => db.get('mediaRefs', [note.id, url]);
    await check([other], { 'Content-Type': 'image/jpeg' });
    assert.equal((await read())?.sourceCheck?.result, 'Source reachable');
    assert.equal((await read())?.sourceCheck?.server, undefined);
    await check([server], { 'Content-Type': 'text/html' });
    assert.equal((await read())?.sourceCheck?.server, undefined);
    await check([server], { 'Content-Type': 'image/jpeg' });
    assert.equal((await read())?.sourceCheck?.server, server);
    assert.equal(await db.count('mediaFiles'), 0);
    await backupMedia(db, { servers: [server, other], fetcher: async () => new Response(body) });
    assert.deepEqual((await db.get('mediaFiles', digest))?.copyUrls, { [server]: url });
    await queueBlossom(db, [digest], [server, other]);
    assert.deepEqual(await db.getAllKeys('blossomOutbox'), [[digest, other]]);
  } finally { db.close(); }
});

test('Blossom sync and posts accept server-processed uploads whose hash or size differs from the local file', async () => {
  const db = await openArchive(crypto.randomUUID());
  const clip = new Uint8Array(await readFile('test/fixtures/clip.mp4'));
  const clipHash = hex(await sha256(clip));
  const transcoded = 'b'.repeat(64);
  const video = 'https://video.twimg.com/ext_tw_video/500/movie.mp4';
  const post = { author: 'alice', id: '500', time: 1234, visibility: 'public' as const, text: video, videos: [video] };
  const primary = 'https://blossom.band', mirror = 'https://mirror.example', cdn = 'https://cdn.example';
  const primaryUrl = 'https://npub1example.blossom.band/' + transcoded + '.mp4';
  const mirrorUrl = mirror + '/' + clipHash + '.mp4';
  const cdnBare = cdn + '/' + transcoded;
  const cdnUrl = cdnBare + '.mp4';
  const settings = { pubkey, handle: 'alice', capture: true, relaySync: false, relays: [] };
  const signal = new AbortController().signal;
  try {
    await stagePosts(db, [post]);
    await backupMedia(db, { fetcher: async () => new Response(clip, { headers: { 'content-type': 'video/mp4' } }) });
    await queueBlossom(db, [clipHash], [primary, mirror, cdn], { forPost: true, capturedVideo: true });
    let uploads = 0;
    const heads: string[] = [];
    await deliverBlossom(db, [primary, mirror, cdn], {
      settings, signal, authorize: async () => event('upload'),
      fetcher: async (input, init) => {
        const url = String(input);
        if (init?.method === 'HEAD') {
          heads.push(url);
          assert.equal(url, cdnUrl);
          return new Response(null, { headers: { 'content-length': '900', 'content-type': 'video/mp4' } });
        }
        uploads++;
        if (url === primary + '/upload') return Response.json({ url: primaryUrl, sha256: transcoded, size: 900 });
        if (url === mirror + '/upload') return Response.json({ url: mirrorUrl, sha256: clipHash, size: clip.length + 11 });
        assert.equal(url, cdn + '/upload');
        return Response.json({ url: cdnBare, sha256: transcoded, size: 900 });
      },
    });
    assert.equal(uploads, 3);
    assert.deepEqual(heads, [cdnUrl]);
    assert.equal(await db.count('blossomOutbox'), 0);

    const entry = await readyCaptureEntry(db, post, [primary, mirror, cdn], key, new Map(), pubkey);
    assert.equal(entry?.event.content, primaryUrl);
    assert.deepEqual(entry?.event.tags.filter(tag => tag[0] === 'imeta'), [
      ['imeta', 'url ' + primaryUrl, 'x ' + transcoded, 'm video/mp4', 'fallback ' + cdnUrl],
    ]);

    // A later sync check verifies the saved transformed receipt and different-sized copy via HEAD without re-uploading.
    await queueBlossom(db, [clipHash], [primary, mirror], { check: true, capturedVideo: true });
    const rechecks: string[] = [];
    await deliverBlossom(db, [primary, mirror], {
      settings, signal, authorize: async () => { throw Error('Unexpected re-upload'); },
      fetcher: async (input, init) => {
        assert.equal(init?.method, 'HEAD');
        const url = String(input);
        rechecks.push(url);
        return new Response(null, {
          headers: { 'content-length': String(url === primaryUrl ? 900 : clip.length + 11), 'content-type': 'video/mp4' },
        });
      },
    });
    assert.deepEqual(rechecks.sort(), [mirrorUrl, primaryUrl].sort());
    assert.equal(await db.count('blossomOutbox'), 0);

    // Check link accepts a different non-empty Content-Length on a configured Blossom server and rejects empty responses.
    const ref = {
      eventId: 'check-1', url: mirrorUrl, expected: clipHash, invalidHash: false,
      poster: false, servers: [], fallbacks: [], status: 'saved' as const, sha256: clipHash,
    };
    await db.put('mediaRefs', ref);
    await checkMediaSource(db, ref, mirrorUrl, [mirror], signal, async () =>
      new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': '0' } }));
    assert.match((await db.get('mediaRefs', ['check-1', mirrorUrl]))?.sourceCheck?.result ?? '', /empty or invalid/);
    await checkMediaSource(db, ref, mirrorUrl, [mirror], signal, async () =>
      new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': String(clip.length + 11) } }));
    assert.equal((await db.get('mediaRefs', ['check-1', mirrorUrl]))?.sourceCheck?.server, mirror);
  } finally { db.close(); }
});
