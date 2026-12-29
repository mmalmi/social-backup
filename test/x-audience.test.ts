import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { generateSecretKey, finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { unzipSync, strFromU8 } from 'fflate';
import { Window } from 'happy-dom';
import { readPublicXOriginal, readPublicXThread } from '../src/x-audience.ts';
import { capturePosts } from '../src/x.ts';
import { xTemplate } from '../src/model.ts';
import { shareableMediaHashes } from '../src/legacy-x.ts';
import { openArchive, readPointer, inventory, queueBroadcast, dump } from '../src/archive.ts';
import { article, publicTweetHTML, publicTweetRecord } from './fixtures.ts';

const draft = { id: '321', author: 'alice', time: 1234, text: 'Line one\nLine two & three' };
const url = 'https://x.com/alice/status/321';
test('X signing fields come from the anonymous permalink and its author-scoped record', async () => {
  const fetchPost = async (body: string, resultURL = url) =>
    readPublicXOriginal('alice', draft.id, async (input, options) => {
      assert.equal(input, url);
      assert.equal(options?.credentials, 'omit');
      assert.equal(options?.cache, 'no-store');
      const response = new Response(body, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(response, 'url', { value: resultURL });
      return response;
    });
  const html = publicTweetHTML('alice', '321', draft.text, draft.time);
  const original = await fetchPost(html);
  assert.deepEqual(original, { ...draft, visibility: 'public' });
  const reply = { reply_to_results: { rest_id: '456' }, reply_to_user_results: { result: { core: { screen_name: 'Bob' } } } };
  const verified = await fetchPost(publicTweetHTML('alice', '321', draft.text, draft.time, [], reply));
  assert.ok(verified);
  const comment = xTemplate(verified, 'alice');
  assert.equal(comment.kind, 1111);
  assert.deepEqual(comment.tags.slice(0, 5), [['r', url], ['I', 'https://x.com/bob/status/456'],
    ['K', 'web'], ['i', 'https://x.com/bob/status/456'], ['k', 'web']]);
  assert.equal(await fetchPost(publicTweetHTML('alice', '321', draft.text, draft.time, [],
    { reply_to_results: { rest_id: '456' } })), undefined);
  assert.equal(await fetchPost(publicTweetHTML('bob', '321', draft.text, draft.time)), undefined);
  assert.equal(await fetchPost(publicTweetHTML('alice', '123', draft.text, draft.time)), undefined);
  assert.equal(await fetchPost(html, url + '5'), undefined);
  assert.equal(await fetchPost('<meta property="og:description" content="Public preview">'), undefined);
  const window = new Window();
  try {
    window.document.body.innerHTML = article('alice', '321', 'Restricted', '<span data-testid="superFollowsLabel"></span>');
    assert.equal(capturePosts(window.document as unknown as Document, 'https://x.com/alice', 'alice')[0].visibility, 'private');
  } finally { await window.happyDOM.abort(); }
});

test('X uses the quote permalink for its exact short link and preserves other links and punctuation', async () => {
  const short = 'https://t.co/quote', expanded = 'https://x.com/alice/status/10';
  const read = (text: string) => readPublicXOriginal('alice', draft.id, async () => {
    const body = publicTweetHTML('alice', draft.id, text, draft.time, [], {
      legacy: { quoted_status_permalink: { url: short, expanded } },
    });
    const response = new Response(body, { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  });
  assert.equal((await read(`See (${short}). ${short}2`))?.text, `See (${expanded}). ${short}2`);
  assert.equal((await read(`See ${expanded}0`))?.text, `See ${expanded}0\n\n${expanded}`);
});

test('X replies to your own posts reply to their Nostr copies instead of their X URLs', () => {
  const secret = generateSecretKey(), owner = getPublicKey(secret);
  const link = (id: string) => 'https://x.com/alice/status/' + id;
  const sign = (id: string, replyTo?: { author: string; id: string }, parent?: Parameters<typeof xTemplate>[2]) =>
    finalizeEvent(xTemplate({ id, author: 'alice', time: 1234, text: 'Post ' + id, ...(replyTo && { replyTo }) }, 'alice', parent), secret);
  const linkTags = (event: { tags: string[][] }) => event.tags.filter(([name]) => 'eEpPiIkKr'.includes(name));
  const head = sign('100');
  const second = sign('101', { author: 'alice', id: '100' }, head);
  const third = sign('102', { author: 'alice', id: '101' }, second);
  assert.equal(second.kind, 1);
  assert.deepEqual(linkTags(second), [['r', link('101')], ['i', link('101')], ['k', 'web'],
    ['e', head.id, '', 'root', owner], ['p', owner]]);
  assert.equal(third.kind, 1);
  assert.deepEqual(linkTags(third), [['r', link('102')], ['i', link('102')], ['k', 'web'],
    ['e', head.id, '', 'root', owner], ['e', second.id, '', 'reply', owner], ['p', owner]]);

  // A follow-up to your own comment on someone else's post stays in that post's comment thread.
  const comment = sign('200', { author: 'bob', id: '50' });
  const followUp = sign('201', { author: 'alice', id: '200' }, comment);
  assert.equal(followUp.kind, 1111);
  assert.deepEqual(linkTags(followUp), [['r', link('201')], ['I', 'https://x.com/bob/status/50'], ['K', 'web'],
    ['e', comment.id, '', owner], ['k', '1111'], ['p', owner]]);

  const reaction = finalizeEvent({ kind: 7, created_at: 1, tags: [], content: '+' }, secret);
  const reply = { id: '300', author: 'alice', time: 1234, text: 'Reply', replyTo: { author: 'alice', id: '100' } };
  assert.throws(() => xTemplate(reply, 'alice', reaction), /reply parent/);
  assert.throws(() => xTemplate({ ...reply, replyTo: { author: 'bob', id: '100' } }, 'alice', head), /reply parent/);
});

test('X media and photo-only posts use only the attachments belonging to the public original', async () => {
  const photo = 'https://pbs.twimg.com/media/photo.jpg';
  for (const caption of ['', 'Caption']) {
    for (const parent of [url, 'https://x.com/alice/status/123']) {
      const media = [{ type: 'photo', media_url_https: photo, expanded_url: parent + '/photo/1' }];
      const html = publicTweetHTML('alice', '321', caption, draft.time, media) +
        '<img src="https://pbs.twimg.com/media/other.jpg">';
      const original = await readPublicXOriginal('alice', draft.id, async () => {
        const response = new Response(html, { headers: { 'content-type': 'text/html' } });
        Object.defineProperty(response, 'url', {value: url});
        return response;
      });
      assert.equal(original?.text, parent === url ? [caption, photo].filter(Boolean).join('\n\n') : undefined);
    }
  }
});

test('old X backups preserve their contents locally and lose pending public sends and index deliveries', async () => {
  const key = generateSecretKey(), pubkey = getPublicKey(key), name = crypto.randomUUID();
  const event = (text: string) => JSON.parse(JSON.stringify(finalizeEvent({kind:1,content:text,created_at:10,tags:[]},key)));
  const held = event('Former X capture'), native = event('Independent Nostr note');
  const relay = 'wss://migration.example/';
  const old = await openDB(name, 5, {upgrade(db) {
    for (const store of ['blocks','meta','events','sources','drafts','outbox','xMedia','xMatches','mediaFiles','cursors']) {
      const s = db.createObjectStore(store);
      if (store === 'events') s.createIndex('created_at', 'created_at');
    }
    db.createObjectStore('mediaRefs',{keyPath:['eventId','url']}).createIndex('url','url');
  }});
  for (const [post, source] of [[held,'x:321'],[native,'x:654']] as const) {
    await old.put('events',post,post.id); await old.put('sources',post.id,source);
    await old.put('outbox',{id:post.id,relay},[post.id,relay]);
  }
  await old.put('xMatches',draft,'x:654');
  await old.put('drafts',draft,'x:100');
  await old.put('meta',{hash:'original',server:'https://example.com',pending:[relay],acknowledged:[],event:native},'indexPointer');
  old.close();
  const db = await openArchive(name);
  try {
    assert.equal(await db.get('heldEvents',held.id),'x:321');
    assert.equal(await db.get('heldEvents',native.id),undefined);
    assert.equal((await db.get('localCaptures','x:100'))?.visibility,'unknown');
    assert.deepEqual((await readPointer(db))?.pending,[]);
    assert.equal(await queueBroadcast(db,{pubkey,relays:[relay],relaySync:false}),1);
    assert.deepEqual((await db.getAll('outbox')).map(row=>row.id),[native.id]);
    assert.deepEqual((await inventory(db,0,100))?.map(row=>row.id),[native.id]);
    const zip = unzipSync(await dump(db,pubkey));
    assert.match(strFromU8(zip['events.jsonl']), /Former X capture/);
    const hashes = ['a','b','c'].map(s => s.repeat(64));
    for (const [i,id] of [native.id, held.id, 'facebook:123'].entries())
      await db.put('mediaRefs',{eventId:id,url:'https://photo.example/'+i,sha256:hashes[i],fallbacks:[],servers:[],poster:false,status:'saved',invalidHash:false});
    assert.deepEqual(await shareableMediaHashes(db),new Set([hashes[0]]));
  } finally { db.close(); }
});

test('X client-only shell resolves signed-out posts and threads via guest GraphQL, ignoring foreign chunk URLs', async () => {
  const bearer = 'Bearer ' + 'A'.repeat(60);
  const detailChunk = 'https://abs.twimg.com/x-web/x-web/assets/detail-v1.js';
  const singleChunk = 'https://abs.twimg.com/x-web/x-web/assets/single-v1.js';
  const entryUrl = 'https://abs.twimg.com/x-web/x-web/entry-client-logged-out-v1.js';
  const shellHTML = (version: string, chunks: string[], auth = bearer) =>
    `<!doctype html><script>const auth={"Authorization":"${auth}"};</script>` +
    `<link rel="modulepreload" href="${entryUrl}">` +
    `<script>window.__INITIAL_DATA__=${JSON.stringify({ appMetadata: { appVersion: version }, isSsrDisabled: true, routeChunkHrefs: chunks })};</script>`;
  const reply = publicTweetRecord('alice', '322', 'Follow-up', 1235, [], {
    reply_to_results: { rest_id: '321' },
    reply_to_user_results: { result: { core: { screen_name: 'alice' } } },
  });
  const media = [{
    type: 'video',
    expanded_url: 'https://x.com/alice/status/321/video/1',
    media_url_https: 'https://pbs.twimg.com/thumb.jpg',
    video_info: { variants: [{ bitrate: 800, url: 'https://video.twimg.com/clip.mp4' }] },
  }];
  const fullFocal = publicTweetRecord('alice', '321', 'Video post https://t.co/m', 1234, media, {
    details: { full_text: 'Video post https://t.co/m', display_text_range: [0, 10], created_at_ms: 1234000 },
  });
  // Slim top-level metadata lacks media expanded_url, video_info and display_text_range (matching live X).
  const slimHead = {
    __typename: 'Tweet',
    rest_id: '321',
    core: { user_results: { result: { core: { screen_name: 'alice' } } } },
    details: { full_text: 'Video post https://t.co/m', created_at_ms: 1234000 },
    media_entities2: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/thumb.jpg' }],
  };
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const href = String(input);
    calls.push((init?.method ?? 'GET') + ' ' + href.split('?')[0]);
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    if (href === url) {
      const html = shellHTML('v1', ['https://evil.example/x-web/bad.js', 'https://abs.twimg.com/other/bad.js', detailChunk, singleChunk]);
      const res = new Response(html, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: url });
      return res;
    }
    if (href === detailChunk) {
      return new Response('params:{id:`DetailOpId12345`,metadata:{name:`ignored`},name:`TweetDetail`,operationKind:`query`,text:null,providedVariables:{__relay_internal__pv__flagA:a}}');
    }
    if (href === singleChunk) {
      return new Response('params:{id:`SingleOpId12345`,metadata:{},name:`TweetResultByRestId`,operationKind:`query`,text:null,providedVariables:{__relay_internal__pv__flagB:b}}');
    }
    if (href === 'https://api.x.com/1.1/guest/activate.json') {
      assert.equal(init?.method, 'POST');
      assert.equal((init?.headers as Record<string, string>).Authorization, bearer);
      return new Response(JSON.stringify({ guest_token: '998877665544' }), { headers: { 'content-type': 'application/json' } });
    }
    if (href.startsWith('https://api.x.com/graphql/DetailOpId12345/TweetDetail?')) {
      const vars = JSON.parse(new URL(href).searchParams.get('variables')!);
      assert.equal(vars.focalTweetId, '321');
      assert.equal(vars.withFocalTweet, true);
      assert.equal(vars.__relay_internal__pv__flagA, false);
      assert.equal((init?.headers as Record<string, string>)['x-guest-token'], '998877665544');
      return new Response(JSON.stringify({
        data: {
          tweet_result_by_rest_id: { result: slimHead },
          threaded_conversation_with_injections_v2: {
            instructions: [{
              __typename: 'TimelineAddEntries',
              entries: [
                { content: { itemContent: { tweet_results: { result: fullFocal } } } },
                { content: { items: [{ item: { itemContent: { tweet_results: { result: reply } } } }] } },
              ],
            }],
          },
        },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (href.startsWith('https://api.x.com/graphql/SingleOpId12345/TweetResultByRestId?')) {
      const vars = JSON.parse(new URL(href).searchParams.get('variables')!);
      assert.equal(vars.restId, '322');
      assert.equal(vars.__relay_internal__pv__flagB, false);
      return new Response(JSON.stringify({ data: { tweet_result_by_rest_id: { result: reply } } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    throw Error('Unexpected request: ' + href);
  };

  // Cold start discovers both operations in one batch and recovers the full video focal tweet + self-reply.
  const thread = await readPublicXThread('alice', '321', fetcher);
  assert.equal(thread.length, 2);
  assert.equal(thread[0].text, 'Video post\n\nhttps://video.twimg.com/clip.mp4');
  assert.deepEqual(thread[0].videos, ['https://video.twimg.com/clip.mp4']);
  assert.equal(thread[1].id, '322');
  assert.deepEqual(thread[1].replyTo, { author: 'alice', id: '321' });
  assert.ok(!calls.some(call => call.includes('evil.example') || call.includes('/other/bad.js')));

  // Warm cache reuses the discovered op and guest token in a single GraphQL request.
  const beforeWarm = calls.length;
  const second = await readPublicXOriginal('alice', '322', fetcher);
  assert.equal(second?.text, 'Follow-up');
  assert.equal(calls.length - beforeWarm, 1);
});

test('X guest GraphQL refreshes expired guest tokens and rediscovers rotated query IDs', async () => {
  const bearer = 'Bearer ' + 'B'.repeat(60);
  const chunkV1 = 'https://abs.twimg.com/x-web/x-web/assets/single-v1.js';
  const chunkV2 = 'https://abs.twimg.com/x-web/x-web/assets/single-v2.js';
  let version = 'v1';
  let tokenSeq = 0;
  let expiredOnce = false;
  const shell = (ver: string, chunk: string) =>
    `<!doctype html><script>const auth={"Authorization":"${bearer}"};</script>` +
    `<script>window.__INITIAL_DATA__=${JSON.stringify({ appMetadata: { appVersion: ver }, routeChunkHrefs: [chunk] })};</script>`;
  const fetcher: typeof fetch = async (input, init) => {
    const href = String(input);
    if (href === url) {
      const res = new Response(shell(version, version === 'v1' ? chunkV1 : chunkV2), { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: url });
      return res;
    }
    if (href === chunkV1) return new Response('params:{id:`OldQueryId123`,metadata:{},name:`TweetResultByRestId`,operationKind:`query`,providedVariables:{__relay_internal__pv__old:a}}');
    if (href === chunkV2) return new Response('params:{id:`NewQueryId456`,metadata:{},name:`TweetResultByRestId`,operationKind:`query`,providedVariables:{__relay_internal__pv__new:b}}');
    if (href === 'https://api.x.com/1.1/guest/activate.json') {
      return new Response(JSON.stringify({ guest_token: '100000000' + (++tokenSeq) }), { headers: { 'content-type': 'application/json' } });
    }
    if (href.startsWith('https://api.x.com/graphql/OldQueryId123/TweetResultByRestId?')) {
      const token = (init?.headers as Record<string, string>)['x-guest-token'];
      if (!expiredOnce && token === '1000000001') {
        expiredOnce = true;
        return new Response('{"errors":[{"code":239}]}', { status: 403 });
      }
      if (version === 'v2') {
        return new Response('{"errors":[{"code":"GRAPHQL_VALIDATION_FAILED"}]}', { status: 422 });
      }
      return new Response(JSON.stringify({ data: { tweet_result_by_rest_id: { result: publicTweetRecord('alice', '321', 'First', 1234) } } }));
    }
    if (href.startsWith('https://api.x.com/graphql/NewQueryId456/TweetResultByRestId?')) {
      const vars = JSON.parse(new URL(href).searchParams.get('variables')!);
      assert.equal(vars.__relay_internal__pv__new, false);
      return new Response(JSON.stringify({ data: { tweet_result_by_rest_id: { result: publicTweetRecord('alice', '321', 'After deploy', 1234) } } }));
    }
    throw Error('Unexpected request: ' + href);
  };

  // First call hits expired guest token (403), activates a second guest token, and succeeds.
  assert.equal((await readPublicXOriginal('alice', '321', fetcher))?.text, 'First');
  assert.equal(tokenSeq, 2);

  // Simulate an X deployment rotating the query ID (422): refreshes shell + chunks and succeeds.
  version = 'v2';
  assert.equal((await readPublicXOriginal('alice', '321', fetcher))?.text, 'After deploy');
});

test('X falls back to publish.x.com/oembed when guest GraphQL is blocked and still verifies author and media', async () => {
  const id = '2137676766294479124';
  const postUrl = 'https://x.com/alice/status/' + id;
  const oembedPayload = (author: string, postId: string, bodyHtml: string) => JSON.stringify({
    type: 'rich',
    url: 'https://x.com/' + author + '/status/' + postId,
    author_url: 'https://x.com/' + author,
    html: `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${bodyHtml}</p>&mdash; Alice (@${author}) <a href="https://x.com/${author}/status/${postId}">December 28, 2026</a></blockquote>`,
  });
  const calls: string[] = [];
  const oembedBodies = new Map<string, string>([
    [id, oembedPayload('alice', id, 'Hello &amp; welcome!<br><br><a href="https://x.com/bob">@bob</a>')],
    ['2137676766294479125', oembedPayload('alice', '2137676766294479125', 'Photo caption <a href="https://t.co/abc">https://t.co/abc</a> <a href="https://t.co/pic1">pic.twitter.com/pic1</a>')],
    ['2137676766294479126', oembedPayload('bob', '2137676766294479126', 'Spoofed author')],
  ]);
  const fetcher: typeof fetch = async (input, init) => {
    const href = String(input);
    calls.push(href.split('?')[0]);
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    if (href.startsWith('https://x.com/alice/status/')) {
      const html = '<!doctype html><script>window.__INITIAL_DATA__={"isSsrDisabled":true};</script>';
      const res = new Response(html, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: href });
      return res;
    }
    if (href.startsWith('https://publish.x.com/oembed?')) {
      const target = new URL(href).searchParams.get('url') ?? '';
      const targetId = target.split('/').pop() ?? '';
      const body = oembedBodies.get(targetId);
      return body ? new Response(body, { headers: { 'content-type': 'application/json' } }) : new Response('', { status: 404 });
    }
    throw Error('Unexpected request: ' + href);
  };

  // First call detects client shell without GraphQL config and falls back to oembed.
  const plain = await readPublicXThread('alice', id, fetcher, AbortSignal.timeout(5000), fetcher, {
    id, author: 'alice', time: 1798496831, text: 'Hello & welcome!\n\n@bob',
  });
  assert.equal(plain.length, 1);
  assert.equal(plain[0].visibility, 'public');
  assert.equal(plain[0].text, 'Hello & welcome!\n\n@bob');
  assert.equal(plain[0].time, Math.floor(Number((BigInt(id) >> 22n) + 1288834974657n) / 1000));

  // Second call goes straight to oembed during GraphQL backoff and confirms DOM photo capture.
  const beforePhoto = calls.length;
  const photoId = '2137676766294479125';
  const photoDom = {
    id: photoId, author: 'alice', time: 1798496831,
    text: 'Photo caption https://example.com/demo\n\nhttps://pbs.twimg.com/media/pic1.jpg',
  };
  const withPhoto = await readPublicXThread('alice', photoId, fetcher, AbortSignal.timeout(5000), fetcher, photoDom);
  assert.equal(calls.length - beforePhoto, 1);
  assert.equal(withPhoto.length, 1);
  assert.equal(withPhoto[0].text, photoDom.text);

  // Rejects DOM attachment on a text-only post, caption mismatch, truncated DOM, replies-tab fallback ('none'), and wrong author.
  assert.deepEqual(await readPublicXThread('alice', id, fetcher, AbortSignal.timeout(5000), fetcher, {
    id, author: 'alice', time: 1798496831, text: 'Hello & welcome!\n\n@bob\n\nhttps://pbs.twimg.com/media/fake.jpg',
  }), []);
  assert.deepEqual(await readPublicXThread('alice', id, fetcher, AbortSignal.timeout(5000), fetcher, {
    id, author: 'alice', time: 1798496831, text: 'Different text',
  }), []);
  assert.deepEqual(await readPublicXThread('alice', id, fetcher, AbortSignal.timeout(5000), fetcher, {
    id, author: 'alice', time: 1798496831, text: 'Hello & welcome!\n\n@bob', truncated: true,
  }), []);
  assert.deepEqual(await readPublicXThread('alice', id, fetcher, AbortSignal.timeout(5000), fetcher, 'none'), []);
  assert.equal(await readPublicXOriginal('alice', '2137676766294479126', fetcher), undefined);
  assert.equal(await readPublicXOriginal('alice', '2137676766294479999', fetcher), undefined);
  assert.ok(postUrl.endsWith(id));
});
