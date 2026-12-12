import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { capturePosts } from '../src/x.ts';
import { xTemplate, relayList } from '../src/model.ts';
import { profileHTML, article, currentArticle, replyRow } from './fixtures.ts';
function capture(html: string, url = 'https://x.com/alice', handle = 'alice') {
  const win = new Window({
    url,
    settings: {
      disableCSSFileLoading: true,
      disableJavaScriptFileLoading: true,
      disableComputedStyleRendering: true,
    },
  });
  win.document.body.innerHTML = html;
  const posts = capturePosts(win.document as unknown as Document, url, handle);
  win.happyDOM.abort();
  return posts;
}
test('configured profile and outer permalink must agree regardless of the viewing account', () => {
  assert.equal(capture(profileHTML).length, 1);
  for (const path of ['/bob', '/home', '/alice/status/123', '/alice/likes', '/search?q=alice'])
    assert.deepEqual(capture(profileHTML, 'https://x.com' + path), []);
  assert.deepEqual(capture(profileHTML).map(post => post.author), ['alice']);
  assert.deepEqual(
    capture(profileHTML.replace('href="/alice/status/', 'href="https://evil.test/alice/status/')),
    [],
  );
  assert.deepEqual(capture(profileHTML, 'https://evil.test/alice'), []);
});
test('text, emoji, timestamp, case and canonical permalink', () => {
  const [post] = capture(profileHTML, 'https://x.com/ALICE/with_replies');
  assert.equal(post.text, 'Hello\nbackup 🌲');
  const note = xTemplate(post, 'alice');
  assert.equal(note.created_at, 1704164645);
  assert.equal(note.kind, 1);
  assert.deepEqual(note.tags, [
    ['r', 'https://x.com/alice/status/123'],
    ['i', 'https://x.com/alice/status/123'],
    ['k', 'web'],
    ['client', 'Social Backup'],
  ]);
});
test('mark truncated text and skip foreign reposts and nested quotations', () => {
  const nested = '<div role="link">' + article('alice', '222', 'quoted body') + '</div>';
  const html =
    profileHTML +
    article('bob', '111', null, nested) +
    article(
      'alice',
      '333',
      'partial',
      '<button data-testid="tweet-text-show-more-link">Show more</button>',
    );
  // A long post is kept so the background can replace it with its full public text.
  assert.deepEqual(
    capture(html).map((p) => [p.id, !!p.truncated]),
    [['123', false], ['333', true]],
  );
});
test('media-only post retains its image URL', () => {
  const html =
    profileHTML +
    article(
      'alice',
      '333',
      null,
      '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/abc.jpg"></div>',
    );
  assert.equal(capture(html).at(-1)?.text, 'https://pbs.twimg.com/media/abc.jpg');
});
test('all mounted X photos need a source before signing the post', () => {
  const photo = '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/a.jpg"></div>';
  const waiting = '<div data-testid="tweetPhoto"><img></div>';
  assert.deepEqual(capture(article('alice', '456', 'Two photos', photo + waiting)), []);
  assert.equal(
    capture(article('alice', '456', 'Two photos', photo + photo.replace('a.jpg', 'b.jpg')))[0].text,
    'Two photos\n\nhttps://pbs.twimg.com/media/a.jpg\n\nhttps://pbs.twimg.com/media/b.jpg',
  );
});
test('relay validation and deduplication', () => {
  assert.deepEqual(relayList('wss://example.org\nwss://example.org/'), ['wss://example.org/']);
  for (const url of [
    'https://x.com',
    'ws://example.org',
    'wss://user:pw@example.org',
    'wss://example.org/#x',
  ])
    assert.throws(() => relayList(url));
});
test('anonymized live X profile DOM preserves the exact date behind the abbreviated UI', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('./live-profile.html', import.meta.url), 'utf8');
  const [post] = capture(html, 'https://x.com/Alice');
  assert.deepEqual(post, {
    id: '123',
    author: 'alice',
    time: 1704164645,
    text: Array(7).fill('sample').join(' '),
  });
});
test('signed ms tag preserves source precision and cross-checks Snowflake timestamps', () => {
  const ms = 1704164645789;
  const id = (((BigInt(ms) - 1288834974657n) << 22n) + 32n).toString();
  const [p] = capture(profileHTML.replace('/alice/status/123', '/alice/status/' + id));
  const event = xTemplate(p, 'alice');
  assert.equal(event.created_at, 1704164645);
  assert.deepEqual(event.tags.at(-1), ['ms', String(ms)]);
  const [legacy] = capture(profileHTML.replace('03:04:05Z', '03:04:05.123Z'));
  assert.deepEqual(xTemplate(legacy, 'alice').tags.at(-1), ['ms', '1704164645123']);
  assert.ok(!xTemplate({ ...p, time: p.time + 2 }, 'alice').tags.some((t) => t[0] === 'ms'));
});

test('video capture prefers a direct MP4 and identifies a poster-only capture', () => {
  const video = 'https://video.twimg.com/ext_tw_video/123/clip.mp4?tag=1';
  const image = 'https://pbs.twimg.com/media/poster.jpg';
  const player = (src: string) =>
    article(
      'alice',
      '333',
      null,
      '<video poster="' + image + '"><source src="' + src + '"></video>',
    );
  const direct = capture(profileHTML + player(video)).at(-1);
  assert.ok(direct);
  assert.equal(direct.text, video);
  assert.equal(direct.posters, undefined);
  const poster = capture(profileHTML + player('blob:https://x.com/123')).at(-1);
  assert.ok(poster);
  assert.deepEqual(poster.posters, [image]);
  assert.equal(poster.text, image);
});

test('scroll keeps recycled rows while a previous capture batch is saving', async (t) => {
  const win = new Window({ url: 'https://x.com/alice' });
  t.after(() => win.happyDOM.abort());
  const holding = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const captured: string[] = [];
  Object.assign(win, {
    chrome: {
      storage: { onChanged: { addListener() {} } },
      runtime: {
        id: 'fixture',
        async sendMessage(msg: { type: string; posts?: { id: string }[] }) {
          if (msg.type === 'captureConfig')
            return { ok: true, value: { capture: true, handle: 'alice', pubkey: 'owner' } };
          const ids = msg.posts!.map((post) => post.id);
          if (!captured.length) {
            started.resolve();
            await holding.promise;
          }
          captured.push(...ids);
          if (captured.includes('3')) done.resolve();
          return { ok: true };
        },
      },
    },
  });
  const { build } = await import('esbuild');
  const bundle = await build({
    entryPoints: ['src/content.ts'],
    bundle: true,
    format: 'iife',
    write: false,
  });
  win.document.body.innerHTML = article('alice', '1');
  win.eval(bundle.outputFiles[0].text);
  await started.promise;
  for (const id of ['2', '3']) {
    win.document.body.innerHTML = article('alice', id);
    win.dispatchEvent(new win.Event('scroll'));
    await new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()));
  }
  holding.resolve();
  await done.promise;
  assert.deepEqual(captured, ['1', '2', '3']);
});

test('the page reports its own posts that stay out of the backup, and takes the report back once they are saved', async (t) => {
  const win = new Window({ url: 'https://x.com/alice' });
  t.after(() => win.happyDOM.abort());
  // The page's clock, moved by hand.
  win.eval('globalThis.__skew = 0; const now = Date.now.bind(Date); Date.now = () => now() + globalThis.__skew;');
  const sent: { type: string; unsaved?: number; failed?: boolean }[] = [];
  let saved = false;
  Object.assign(win, {
    chrome: {
      storage: { onChanged: { addListener() {} } },
      runtime: {
        id: 'fixture',
        async sendMessage(msg: { type: string; ids?: string[]; unsaved?: number; failed?: boolean }) {
          sent.push(msg);
          if (msg.type === 'captureConfig') return { ok: true, value: { capture: true, handle: 'alice', pubkey: 'owner' } };
          // The background accepts the capture and leaves the post out, as for a long post it cannot read in full.
          if (msg.type === 'savedPosts') return { ok: true, value: saved ? msg.ids!.map((id) => ({ id, onNostr: true })) : [] };
          return { ok: true };
        },
      },
    },
  });
  const { build } = await import('esbuild');
  const bundle = await build({ entryPoints: ['src/content.ts'], bundle: true, format: 'iife', write: false });
  win.document.body.innerHTML = article('alice', '1');
  win.eval(bundle.outputFiles[0].text);
  const frames = async (count = 3) => {
    for (let i = 0; i < count; i++) {
      win.dispatchEvent(new win.Event('scroll'));
      await new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const reports = () => sent.filter((msg) => msg.type === 'pageStatus').map(({ unsaved, failed }) => ({ unsaved, failed }));
  await frames();
  assert.ok(sent.some((msg) => msg.type === 'capture'));
  // Right after the capture the post may still be on its way: nothing is reported.
  assert.deepEqual(reports(), []);
  win.eval('__skew += 16000');
  await frames();
  assert.deepEqual(reports(), [{ unsaved: 1, failed: undefined }]);
  // The next request for settings carries the report, so the dot stays as it is.
  win.dispatchEvent(new win.Event('focus'));
  await frames(1);
  assert.equal(sent.findLast((msg) => msg.type === 'captureConfig')?.unsaved, 1);
  // Once the backup has the post, the report is taken back.
  saved = true;
  win.eval('__skew += 61000');
  await frames();
  assert.deepEqual(reports(), [{ unsaved: 1, failed: undefined }, { unsaved: undefined, failed: undefined }]);
});

test('a quote card points to its own permalink, separate from the outer commentary', () => {
  const quote =
    '<div data-testid="quoteTweet" role="link"><span data-testid="tweetText">Original text</span><a href="/alice/status/10"><time>Earlier</time></a></div>';
  const [post] = capture(article('alice', '20', 'Commentary', quote));
  assert.equal(post.text, 'Commentary\n\nhttps://x.com/alice/status/10');
  assert.equal(post.hasQuoteCard, true);
});

test('following list reads only cells in the main column of your own following page', async () => {
  const { captureFollows, followingHandle, followingTotal } = await import('../src/x.ts');
  const cell = (handle: string) => '<div data-testid="UserCell"><a href="/' + handle + '">' + handle + '</a></div>';
  const html = '<div data-testid="primaryColumn">' + cell('Bob') + cell('carol') + cell('alice') + '</div>' +
    '<aside>' + cell('suggested') + '</aside>';
  const window = new Window({ url: 'https://x.com/alice/following' });
  try {
    window.document.body.innerHTML = html;
    const doc = window.document as unknown as Document;
    assert.equal(followingHandle('https://x.com/Alice/following'), 'alice');
    assert.deepEqual(captureFollows(doc, 'https://x.com/alice/following', 'alice'), ['bob', 'carol']);
    assert.deepEqual(captureFollows(doc, 'https://x.com/bob/following', 'alice'), []);
    doc.body.innerHTML = '<div data-testid="primaryColumn"><a href="/alice/following"><span title="1,234">1.2K</span> Following</a></div>';
    assert.equal(followingTotal(doc, 'https://x.com/alice', 'alice'), 1234);
    assert.equal(followingTotal(doc, 'https://x.com/bob', 'alice'), undefined);
    doc.querySelector('span')!.removeAttribute('title');
    assert.equal(followingTotal(doc, 'https://x.com/alice', 'alice'), undefined);
    doc.querySelector('span')!.textContent = '691';
    assert.equal(followingTotal(doc, 'https://x.com/alice', 'alice'), 691);
    doc.querySelector('a')!.setAttribute('href', '/other/following');
    assert.equal(followingTotal(doc, 'https://x.com/alice', 'alice'), undefined);
  } finally {
    await window.happyDOM.abort();
  }
});

test('your own verification post is found on any X page, such as the home timeline', async () => {
  const { proofPostIds } = await import('../src/x.ts');
  const window = new Window({ url: 'https://x.com/home' });
  try {
    window.document.body.innerHTML = article('alice', '501', 'Verifying npub1abc') + article('bob', '502', 'Verifying npub1abc') +
      article('alice', '503', 'Lunch');
    const doc = window.document as unknown as Document;
    assert.deepEqual(proofPostIds(doc, 'alice', (text) => text.startsWith('Verifying')), ['501']);
    assert.deepEqual(proofPostIds(doc, 'carol', () => true), []);
  } finally {
    await window.happyDOM.abort();
  }
});

test('if X changes its page, posts are still found by their permalink and filled from the public original', () => {
  // No test IDs at all: a plain article with a timestamp permalink and text in an unknown element.
  const changed = '<article><div><a href="/alice/status/77"><time datetime="2024-01-02T03:04:05Z">Jan 2</time></a></div><div>Hello</div></article>';
  assert.deepEqual(capture(changed), [{
    id: '77', author: 'alice', time: 1704164645, truncated: true, text: 'https://x.com/alice/status/77',
  }]);
  // A tagged post whose text has not mounted yet waits for its public original the same way.
  assert.equal(capture(article('alice', '78', null))[0].truncated, true);
});

test('current X timestamps, media and quotes coexist with legacy posts', () => {
  const photo = '<img src="https://pbs.twimg.com/media/one?format=jpg">';
  const quote = '<div role="link">' + currentArticle('bob', '88', 'Quoted') + '</div>';
  const current = currentArticle('alice', '77', 'Current', photo + quote);
  assert.equal(capture(currentArticle('alice', '78', '❤️').replace('lang="en"', 'class="whitespace-pre-wrap"'))[0].text, '❤️');
  const posts = capture(article('alice', '99', 'Legacy') + current);
  assert.deepEqual(posts.map(p => p.id), ['99', '77']);
  assert.deepEqual(posts[1], {author:'alice', id:'77', time:1704164645, hasQuoteCard:true,
    text:'Current\n\nhttps://pbs.twimg.com/media/one?format=jpg\n\nhttps://x.com/bob/status/88'});
  assert.deepEqual(capture(currentArticle('bob', '66', 'Foreign', '<div role="link">' + current + '</div>')), []);
  assert.deepEqual(capture('<article><div lang="en" dir="auto"><a data-base-ui-tooltip-trigger href="/alice/status/77">Linked post</a></div></article>'), []);
});

test('client-rendered X timestamps can use a modern post ID without parsing the localized date', () => {
  const ms = 1704164645789;
  const id = ((BigInt(ms) - 1288834974657n) << 22n).toString();
  const hydrated = (id: string) => currentArticle('alice', id, 'Hello').replace(/<script>[\s\S]*?<\/script>/, '');
  const [post] = capture(hydrated(id));
  assert.equal(post?.time, Math.floor(ms / 1000));
  assert.equal(post?.timeMs, ms);
  assert.deepEqual(capture(hydrated('20')), []);
});

test('a profile feed can be recognized from the author, timestamp link and body in each row', () => {
  const id = '1742020000000000000';
  const row = (author: string, href: string, content: string) =>
    `<div><div><a href="/${author}">@${author}</a> · <a href="${href}">2h</a></div><div>${content}</div></div>`;
  const feed = '<main>' + row('alice', '/alice/status/' + id, 'Post with <b>formatting</b>') +
    row('bob', '/bob/status/1742020000000000001', 'Reposted') +
    row('bob', '/alice/status/1742020000000000002', 'Mismatched header') +
    '<div><p>A mention <a href="/alice">@alice</a> and a <a href="/alice/status/42">link</a></p></div></main>';
  const posts = capture(feed);
  assert.deepEqual(posts.map(p => [p.author, p.id, p.text]), [['alice', id, 'Post with formatting']]);
  assert.deepEqual(capture(feed, 'https://x.com/home'), []);
});

const repliesURL = 'https://x.com/Alice/with_replies';
const replyId = '1742020000000000000';
test('X Replies separates conversations, decorative articles, embedded quotes and attachments', () => {
  const quote = '<div role="link">' + article('alice', '40', 'Quoted') + '</div>';
  const parent = replyRow('bob', '1742010000000000000', 'Parent', quote);
  const reply = replyRow('Alice', replyId, 'Thanks <img alt="🌲">', '<img src="https://pbs.twimg.com/media/reply.jpg">');
  const thread = '<ul><li><div>' + parent + reply + replyRow('alice', '1742030000000000000', 'More', quote) + '</div></li></ul>';
  const posts = capture(thread, repliesURL);
  assert.deepEqual(posts.map(p => [p.id, p.text]), [
    [replyId, 'Thanks 🌲\n\nhttps://pbs.twimg.com/media/reply.jpg'],
    ['1742030000000000000', 'More\n\nhttps://x.com/alice/status/40'],
  ]);
  assert.equal(posts[0].replyTo, undefined); // Only the anonymous original can identify the parent.
  assert.equal(posts[0].hasQuoteCard, undefined);
  assert.equal(posts[1].hasQuoteCard, true);
  assert.deepEqual(capture(thread, 'https://x.com/bob/with_replies'), []);
  assert.deepEqual(capture(parent, repliesURL), []);
});

test('X reply identity survives changed wrappers, missing tooltip markers and a missing timestamp', () => {
  const row = replyRow('alice', replyId, 'Hello').replace(' data-base-ui-tooltip-trigger', '');
  const noTime = row.replace(/<span>.*?<\/span>/, '');
  for (const variant of [
    row, row.replace('role="none"', 'role="presentation"'), row.replace('role="none"', ''),
    row.replace('role="none"', '').replace('<a href=', '<i></i><a href='),
    row.replace(/<a [^>]+aria-hidden="true"><\/a>/, ''),
    row.replace('<div dir="auto"', '<span dir="auto"').replace('Hello</div>', 'Hello</span>'),
    row.replace('role="article"', ''), noTime,
    noTime.replace('<article role="none">', '<section>').replace('</article>', '</section>'),
  ]) {
    const [post] = capture(variant, repliesURL);
    assert.deepEqual([post?.id, post?.text], [replyId, 'Hello']);
  }
  assert.deepEqual(capture(noTime.replace('/alice">@alice', '/bob">@bob'), repliesURL), []);
  assert.deepEqual(capture(noTime.replace('/alice">@alice', '/bob">@bob').replace('Hello', '<a href="/alice">@alice</a>'), repliesURL), []);
  assert.deepEqual(capture(noTime.replace('/alice/status/', 'https://example.com/alice/status/'), repliesURL), []);
  assert.deepEqual(capture(row.replace('/alice/status/', '/bob/status/'), repliesURL), []);
  assert.equal(capture(row.replace('<article', '<i data-testid="icon-lock"></i><article'), repliesURL)[0]?.visibility, 'private');
});

test('an empty X reply body during loading cannot invalidate the capture batch', () => {
  const [loading] = capture(replyRow('alice', replyId, ' '), repliesURL);
  assert.equal(loading?.truncated, true);
  assert.equal(loading?.text, 'https://x.com/alice/status/' + replyId);
  assert.doesNotThrow(() => xTemplate(loading, 'alice'));
});
