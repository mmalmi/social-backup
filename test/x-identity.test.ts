import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { checkXProof, contactsTemplate, identityTemplate, proofText, XRateLimited, xClaims } from '../src/x-identity.ts';
import { publicTweetHTML, publicTweetRecord } from './fixtures.ts';

const secret = generateSecretKey(), pubkey = getPublicKey(secret);
const page = (author: string, id: string, text: string, status = 200) => {
  const response = new Response(status === 200 ? publicTweetHTML(author, id, text, 1700000000) : '', {
    status, headers: { 'Content-Type': 'text/html' },
  });
  Object.defineProperty(response, 'url', { value: 'https://x.com/' + author + '/status/' + id });
  return response;
};

test('claims come from NIP-39 i tags in kind 10011 and older kind 0 profiles', () => {
  const event = (kind: number, tags: string[][]) => finalizeEvent({ kind, created_at: 1, tags, content: '' }, secret);
  assert.deepEqual(xClaims(event(10011, [['i', 'twitter:Alice', '123'], ['i', 'github:alice', 'abc']])), [
    { pubkey, handle: 'alice', proof: '123', created_at: 1 },
  ]);
  assert.deepEqual(xClaims(event(0, [['i', 'twitter:bob', '456']])).map((c) => c.handle), ['bob']);
  assert.deepEqual(xClaims(event(10011, [['i', 'twitter:Alice', 'https://twitter.com/Alice/status/789?s=20']])).map(c => c.proof), ['789']);
  assert.deepEqual(xClaims(event(10011, [['i', 'twitter:alice', 'https://x.com/bob/status/789'], ['i', 'twitter:alice', 'https://evil.example/alice/status/789']])), []);
  // A proof must be a tweet ID or a matching X permalink, and the handle a valid X username.
  assert.deepEqual(xClaims(event(10011, [['i', 'twitter:alice', 'allsocial.me'], ['i', 'twitter:not valid!', '1']])), []);
  assert.deepEqual(xClaims(event(1, [['i', 'twitter:alice', '123']])), []);
});

test('a proof tweet must be by the claimed handle and name the claimant key', async () => {
  const claim = { pubkey, handle: 'alice', proof: '99', created_at: 1 };
  assert.equal(await checkXProof(claim, async () => page('alice', '99', proofText(pubkey))), true);
  // nostr.directory's older proofs use the hex key.
  assert.equal(await checkXProof(claim, async () => page('alice', '99', 'Verifying my account on nostr My Public Key: ' + pubkey)), true);
  // Someone copying another person's proof tweet ID fails: the tweet names a different key.
  const other = getPublicKey(generateSecretKey());
  assert.equal(await checkXProof(claim, async () => page('alice', '99', proofText(other))), false);
  assert.equal(await checkXProof(claim, async () => page('alice', '99', '', 404)), false);
  await assert.rejects(checkXProof(claim, async () => page('alice', '99', '', 429)), XRateLimited);

  // Client-only X pages share the discovered guest GraphQL client across proof checks and surface 429s.
  const bearer = 'Bearer ' + 'D'.repeat(60);
  const chunk = 'https://abs.twimg.com/x-web/x-web/assets/proof-v1.js';
  let guestCalls = 0, throttleNext = false;
  const shellFetcher: typeof fetch = async (input) => {
    const href = String(input);
    if (href.startsWith('https://x.com/')) {
      const html = `<script>const auth={"Authorization":"${bearer}"};</script>` +
        `<script>window.__INITIAL_DATA__=${JSON.stringify({ appMetadata: { appVersion: 'proof1' }, routeChunkHrefs: [chunk] })};</script>`;
      const res = new Response(html, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: href });
      return res;
    }
    if (href === chunk) return new Response('params:{id:`ProofOpId1234`,metadata:{},name:`TweetResultByRestId`,operationKind:`query`,providedVariables:{}}');
    if (href === 'https://api.x.com/1.1/guest/activate.json') {
      guestCalls++;
      return new Response(JSON.stringify({ guest_token: '555566667777' }));
    }
    if (href.startsWith('https://api.x.com/graphql/ProofOpId1234/TweetResultByRestId?')) {
      if (throttleNext) return new Response('', { status: 429 });
      const vars = JSON.parse(new URL(href).searchParams.get('variables')!);
      const text = vars.restId === '99' ? proofText(pubkey) : proofText(other);
      return new Response(JSON.stringify({ data: { tweet_result_by_rest_id: { result: publicTweetRecord('alice', vars.restId, text, 1700000000) } } }));
    }
    throw Error('Unexpected request: ' + href);
  };
  assert.equal(await checkXProof(claim, shellFetcher), true);
  assert.equal(await checkXProof({ ...claim, proof: '100' }, shellFetcher), false);
  assert.equal(guestCalls, 1);
  throttleNext = true;
  await assert.rejects(checkXProof(claim, shellFetcher), XRateLimited);

  // Proof checks also succeed via publish.x.com/oembed if guest GraphQL returns 403.
  const blockedId = '2137676766294479124';
  const oembedFetcher: typeof fetch = async (input) => {
    const href = String(input);
    if (href.startsWith('https://x.com/')) {
      const html = `<script>const auth={"Authorization":"${bearer}"};</script><script>window.__INITIAL_DATA__=${JSON.stringify({ appMetadata: { appVersion: 'blk1' }, isSsrDisabled: true, routeChunkHrefs: [chunk] })};</script>`;
      const res = new Response(html, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: href });
      return res;
    }
    if (href === chunk) return new Response('params:{id:`BlockedOp1234`,metadata:{},name:`TweetResultByRestId`,operationKind:`query`,providedVariables:{}}');
    if (href === 'https://api.x.com/1.1/guest/activate.json') return new Response('', { status: 403 });
    if (href.startsWith('https://publish.x.com/oembed?')) {
      return new Response(JSON.stringify({
        type: 'rich',
        url: 'https://x.com/alice/status/' + blockedId,
        author_url: 'https://x.com/alice',
        html: `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${proofText(pubkey)}<br><br>Backed up with <a href="https://t.co/xyz">https://t.co/xyz</a></p>&mdash; Alice (@alice) <a href="https://x.com/alice/status/${blockedId}">December 28, 2026</a></blockquote>`,
      }));
    }
    throw Error('Unexpected request: ' + href);
  };
  assert.equal(await checkXProof({ ...claim, proof: blockedId }, oembedFetcher), true);
});

test('linking replaces only the X claim and following keeps existing contacts', () => {
  const previous = finalizeEvent({ kind: 10011, created_at: 1, content: '', tags: [
    ['i', 'github:alice', 'gist'], ['i', 'twitter:old', '1'],
  ] }, secret);
  assert.deepEqual(identityTemplate(previous, 'alice', '42').tags, [['i', 'github:alice', 'gist'], ['i', 'twitter:alice', '42'], ['client', 'Social Backup']]);
  assert.equal(identityTemplate(undefined, 'alice', '42').kind, 10011);
  const a = getPublicKey(generateSecretKey()), b = getPublicKey(generateSecretKey());
  const contacts = finalizeEvent({ kind: 3, created_at: 1, content: '{"relay":true}', tags: [['p', a, 'wss://r/'], ['t', 'nostr']] }, secret);
  const next = contactsTemplate(contacts, [a, b]);
  assert.equal(next.kind, 3);
  assert.equal(next.content, '{"relay":true}');
  assert.deepEqual(next.tags, [['p', a, 'wss://r/'], ['t', 'nostr'], ['p', b]]);
  assert.ok(proofText(pubkey).endsWith(npubEncode(pubkey)));
});

test('newest verified X post wins across keys, including after the old key re-signs', async () => {

  const { openArchive } = await import('../src/archive.ts');
  const { verifiedTarget, saveDirectory, directoryClaims } = await import('../src/x-directory.ts');
  const db = await openArchive('proof-replacement');
  const replacement = generateSecretKey();
  const claim = (key: Uint8Array, proof: string, created_at: number, kind = 10011) =>
    finalizeEvent({ kind, created_at, tags: proof ? [['i', 'twitter:alice', proof]] : [], content: '' }, key);
  try {
    await saveDirectory(db, [claim(secret, '99', 100), claim(replacement, '100', 2), claim(secret, '99', 200)]);
    const verify = async () => true;
    assert.equal((await verifiedTarget(db, 'alice', verify))?.pubkey, getPublicKey(replacement));
    assert.equal(await verifiedTarget(db, 'alice', async c => c.proof === '99'), undefined);
    await saveDirectory(db, [claim(replacement, '', 3), claim(replacement, '100', 4, 0)]);
    assert.equal((await directoryClaims(db, 'alice')).length, 1);
    assert.equal(await verifiedTarget(db, 'alice', verify), undefined);
  } finally { db.close(); }
});

test('legacy directory references require a live proof and yield to a current identity list', async () => {
  const { openArchive } = await import('../src/archive.ts');
  const { directoryClaims, verifiedTarget } = await import('../src/x-directory.ts');
  const db = await openArchive('legacy-proof-revocation');
  try {
    const [claim] = await directoryClaims(db, 'hodlonaut');
    assert.ok(claim && /^\d+$/.test(claim.proof));
    assert.equal(await verifiedTarget(db, 'hodlonaut', async () => false), undefined);
    assert.equal((await verifiedTarget(db, 'hodlonaut', async () => true))?.pubkey, claim.pubkey);
    // The derived directory row represents a newer, validated NIP-39 list without X.
    await db.put('xDirectory', { pubkey: claim.pubkey, kind: 10011, created_at: 1, id: '1'.repeat(64), handles: [], claims: [] });
    assert.deepEqual(await directoryClaims(db, 'hodlonaut'), []);
    assert.equal(await verifiedTarget(db, 'hodlonaut', async () => true), undefined);
  } finally { db.close(); }
});

test('older directory rows acquire platform-specific proofs on refresh and conflicting claims stay unlinked', async () => {
  const { openArchive } = await import('../src/archive.ts');
  const { saveDirectory, socialDirectoryMatch } = await import('../src/x-directory.ts');
  const db = await openArchive('social-proof-upgrade');
  const link = finalizeEvent({ kind: 0, created_at: 2, content: '{}', tags: [
    ['i', 'instagram:Alice', 'https://www.instagram.com/reel/Proof1/'],
    ['i', 'facebook:123', 'https://www.facebook.com/permalink.php?id=123&story_fbid=456'],
    ['i', 'facebook:alice', 'https://www.facebook.com/other/posts/123'],
    ['i', 'instagram:other', 'https://elsewhere.example/p/Proof1/'],
  ] }, secret);
  try {
    await db.put('xDirectory', { kind: 0, pubkey, created_at: 2, id: link.id, handles: [], claims: [] });
    await saveDirectory(db, [link]);
    assert.equal((await socialDirectoryMatch(db, 'instagram', 'alice'))?.proof.url, 'https://www.instagram.com/reel/Proof1/');
    assert.equal((await socialDirectoryMatch(db, 'facebook', '123'))?.proof.id, '456');
    assert.equal(await socialDirectoryMatch(db, 'facebook', 'alice'), undefined);
    assert.equal(await socialDirectoryMatch(db, 'instagram', 'other'), undefined);
    const conflicting = finalizeEvent({ kind: 10011, created_at: 3, content: '', tags: [['i','instagram:alice','OtherProof']] }, generateSecretKey());
    await saveDirectory(db, [conflicting]);
    assert.equal(await socialDirectoryMatch(db, 'instagram', 'alice'), undefined);
    await saveDirectory(db, [finalizeEvent({ kind: 10011, created_at: 1, content: '', tags: [] }, secret)]);
    assert.equal(await socialDirectoryMatch(db, 'facebook', '123'), undefined);
    assert.equal((await socialDirectoryMatch(db, 'instagram', 'alice'))?.pubkey, conflicting.pubkey);
  } finally { db.close(); }
});
