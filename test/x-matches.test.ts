import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { append, openArchive } from '../src/archive.ts';
import {
  captureKey,
  CROSSPOST_WINDOW_SECONDS,
  crosspostWindows,
  findCrossposts,
} from '../src/x-matches.ts';
import type { Capture, SocialCapture } from '../src/types.ts';

function makeDb(name: string) {
  return openArchive('x-matches-test-' + name + '-' + crypto.randomUUID());
}

test('findCrossposts matches across UTC midnight within a rolling 24h window and excludes >= 24h', async () => {
  const secret = generateSecretKey(),
    owner = getPublicKey(secret);
  const db = await makeDb('rolling-window');
  try {
    // 2023-11-14T23:55:00Z — 5 minutes before UTC midnight.
    const lateNight = Math.floor(Date.parse('2023-11-14T23:55:00Z') / 1000);
    const text = 'Crossing midnight should still recognize the same post within twenty four hours.';
    const note = finalizeEvent({ kind: 1, created_at: lateNight, tags: [], content: text }, secret);
    await append(db, [{ event: note }], owner);

    const posts: Capture[] = [
      // 10 minutes later, next UTC day (00:05Z).
      { id: '1', author: 'alice', time: lateNight + 600, text },
      // 23 hours earlier, previous UTC day.
      { id: '2', author: 'alice', time: lateNight - 23 * 3600, text },
      // 23h59m later.
      { id: '3', author: 'alice', time: lateNight + CROSSPOST_WINDOW_SECONDS - 60, text },
      // Exactly 24h later — outside the window.
      { id: '4', author: 'alice', time: lateNight + CROSSPOST_WINDOW_SECONDS, text },
      // Exactly 24h earlier — outside the window.
      { id: '5', author: 'alice', time: lateNight - CROSSPOST_WINDOW_SECONDS, text },
    ];
    const matches = await findCrossposts(db, owner, posts);
    assert.equal(matches.get('x:1'), note.id);
    assert.equal(matches.get('x:2'), note.id);
    assert.equal(matches.get('x:3'), note.id);
    assert.equal(matches.get('x:4'), undefined);
    assert.equal(matches.get('x:5'), undefined);
  } finally {
    db.close();
  }
});

test('findCrossposts matches captioned media posts across hosts while keeping captionless media separate', async () => {
  const secret = generateSecretKey(),
    owner = getPublicKey(secret);
  const db = await makeDb('media-captions');
  try {
    const time = 1700000000;
    const hash = 'a'.repeat(64);
    const blossom = `https://blossom.band/${hash}.jpg`;
    const captioned = finalizeEvent(
      {
        kind: 1,
        created_at: time,
        tags: [['imeta', 'url ' + blossom, 'x ' + hash]],
        content: `Evening light over Helsinki today!\n\n${blossom}`,
      },
      secret,
    );
    const captionless = finalizeEvent(
      {
        kind: 1,
        created_at: time + 10,
        tags: [['imeta', 'url ' + blossom, 'x ' + hash]],
        content: blossom,
      },
      secret,
    );
    await append(db, [{ event: captioned }, { event: captionless }], owner);

    const xPhoto: Capture = {
      id: '10',
      author: 'alice',
      time: time + 30,
      text: 'Evening light over Helsinki today\n\nhttps://pbs.twimg.com/media/Photo123?format=jpg&name=large',
    };
    const xCaptionless: Capture = {
      id: '11',
      author: 'alice',
      time: time + 30,
      text: 'https://pbs.twimg.com/media/Other456?format=jpg&name=large',
    };
    const igPhoto: SocialCapture = {
      source: 'instagram',
      id: 'Ig1',
      author: 'alice',
      url: 'https://www.instagram.com/p/Ig1/',
      time: time + 60,
      visibility: 'public',
      text: 'Evening light over Helsinki today.',
      media: ['https://scontent.cdninstagram.com/v/pic.jpg'],
    };
    const igCaptionless: SocialCapture = {
      source: 'instagram',
      id: 'Ig2',
      author: 'alice',
      url: 'https://www.instagram.com/p/Ig2/',
      time: time + 60,
      visibility: 'public',
      text: 'https://scontent.cdninstagram.com/v/pic2.jpg',
      media: ['https://scontent.cdninstagram.com/v/pic2.jpg'],
    };

    const matches = await findCrossposts(db, owner, [xPhoto, xCaptionless, igPhoto, igCaptionless]);
    assert.equal(matches.get('x:10'), captioned.id);
    assert.equal(matches.get('instagram:Ig1'), captioned.id);
    assert.equal(matches.get('x:11'), undefined);
    assert.equal(matches.get('instagram:Ig2'), undefined);
  } finally {
    db.close();
  }
});

test('findCrossposts handles short punctuation, medium/long edits, normalized links and protects important tokens', async () => {
  const secret = generateSecretKey(),
    owner = getPublicKey(secret);
  const db = await makeDb('similarity');
  try {
    const time = 1700000000;
    const shortNote = finalizeEvent(
      { kind: 1, created_at: time, tags: [], content: 'Just shipped Social Backup 0.4.14!' },
      secret,
    );
    const oneWord = finalizeEvent(
      { kind: 1, created_at: time, tags: [], content: 'Yes?' },
      secret,
    );
    const mediumNote = finalizeEvent(
      {
        kind: 1,
        created_at: time,
        tags: [],
        content: 'Just released Social Backup with better duplicate detection https://socialbackup.org/',
      },
      secret,
    );
    const vocab = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
    const longWords = Array.from({ length: 210 }, (_, i) => vocab[i % vocab.length]);
    const longBody = longWords.join(' ');
    const longNote = finalizeEvent(
      { kind: 1, created_at: time, tags: [], content: longBody },
      secret,
    );
    await append(db, [{ event: shortNote }, { event: oneWord }, { event: mediumNote }, { event: longNote }], owner);

    const posts: Capture[] = [
      // Short post differing only by punctuation.
      { id: '1', author: 'alice', time: time + 5, text: 'Just shipped Social Backup 0.4.14' },
      // Single-word punctuation mismatch stays separate.
      { id: '2', author: 'alice', time: time + 5, text: 'Yes' },
      // Medium (8 words) with 1 word edited and link trailing slash / sentence dot normalized.
      {
        id: '3',
        author: 'alice',
        time: time + 5,
        text: 'Just released Social Backup with improved duplicate detection https://socialbackup.org.',
      },
      // Different link must NOT match.
      {
        id: '4',
        author: 'alice',
        time: time + 5,
        text: 'Just released Social Backup with better duplicate detection https://other.example/',
      },
      // Version number changed must NOT match.
      { id: '5', author: 'alice', time: time + 5, text: 'Just shipped Social Backup 0.4.15!' },
      // Long (> 180 words) post with a couple of edits still matches.
      {
        id: '6',
        author: 'alice',
        time: time + 5,
        text: longWords.map((w, i) => (i === 10 ? 'editeda' : i === 90 ? 'editedb' : w)).join(' '),
      },
    ];

    const matches = await findCrossposts(db, owner, posts);
    assert.equal(matches.get('x:1'), shortNote.id);
    assert.equal(matches.get('x:2'), undefined);
    assert.equal(matches.get('x:3'), mediumNote.id);
    assert.equal(matches.get('x:4'), undefined);
    assert.equal(matches.get('x:5'), undefined);
    assert.equal(matches.get('x:6'), longNote.id);
  } finally {
    db.close();
  }
});

test('findCrossposts links exact source permalinks across devices and deduplicates across different platforms only', async () => {
  const secret = generateSecretKey(),
    owner = getPublicKey(secret);
  const db = await makeDb('platforms-and-permalinks');
  try {
    const time = 1700000000;
    const text = 'We are launching a brand new community archive tool for everyone this afternoon.';
    const xBackup = finalizeEvent(
      {
        kind: 1,
        created_at: time,
        tags: [
          ['r', 'https://x.com/alice/status/500'],
          ['i', 'https://x.com/alice/status/500'],
          ['k', 'web'],
        ],
        content: text,
      },
      secret,
    );
    const xReplyBackup = finalizeEvent(
      {
        kind: 1111,
        created_at: time,
        tags: [
          ['r', 'https://x.com/alice/status/501'],
          ['I', 'https://x.com/bob/status/1'],
          ['i', 'https://x.com/bob/status/1'],
        ],
        content: 'Agreed!',
      },
      secret,
    );

    const sameX: Capture = { id: '500', author: 'alice', time, text };
    const otherX: Capture = { id: '502', author: 'alice', time: time + 10, text };
    const sameXReply: Capture = {
      id: '501',
      author: 'alice',
      time,
      text: 'Agreed!',
      replyTo: { author: 'bob', id: '1' },
    };
    const fbCrosspost: SocialCapture = {
      source: 'facebook',
      id: '700',
      author: 'alice',
      url: 'https://www.facebook.com/alice/posts/700',
      time: time + 300,
      visibility: 'public',
      text,
    };

    const posts = [sameX, otherX, sameXReply, fbCrosspost];
    const textEligible = new Set([captureKey(sameX), captureKey(otherX), captureKey(fbCrosspost)]);
    const matches = await findCrossposts(db, owner, posts, {
      textEligible,
      extraEvents: [xBackup, xReplyBackup],
    });
    // Exact permalink match for the same tweet (e.g. already backed up on another device).
    assert.equal(matches.get('x:500'), xBackup.id);
    // Exact permalink match for a kind 1111 X reply, even though it is not text-eligible.
    assert.equal(matches.get('x:501'), xReplyBackup.id);
    // A different tweet on X is NOT suppressed by an earlier X backup.
    assert.equal(matches.get('x:502'), undefined);
    // A Facebook crosspost with the same text IS linked to the X backup already on Nostr.
    assert.equal(matches.get('facebook:700'), xBackup.id);
  } finally {
    db.close();
  }
});

test('crosspostWindows uses a shared 48h open window for recent posts and coalesces snapped historical days', () => {
  const now = 1796952000;
  // Two recent posts within 24h of now share one open recent window.
  assert.deepEqual(crosspostWindows([now - 60, now - 36000], now), [
    { since: now - 2 * CROSSPOST_WINDOW_SECONDS, recent: true },
  ]);
  // A pinned post from 2023 plus a recent post produce two disjoint windows without exact post timestamps.
  const old = 1700000000;
  const windows = crosspostWindows([old, now - 120], now);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].recent, false);
  assert.ok(windows[0].since <= old - CROSSPOST_WINDOW_SECONDS);
  assert.ok((windows[0].until ?? 0) >= old + CROSSPOST_WINDOW_SECONDS);
  assert.equal(windows[0].since % CROSSPOST_WINDOW_SECONDS, 0);
  assert.equal((windows[0].until ?? 0) % CROSSPOST_WINDOW_SECONDS, 0);
  assert.deepEqual(windows[1], { since: now - 2 * CROSSPOST_WINDOW_SECONDS, recent: true });
});
