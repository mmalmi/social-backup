import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { createFollowLinks } from '../src/follow-links.ts';

const cases = [
  { network: 'x', url: 'https://x.com/me/following', main: 'data-testid="primaryColumn"', row: 'data-testid="UserCell"', alice: '/alice', bob: '/bob' },
  { network: 'instagram', url: 'https://www.instagram.com/me/', main: 'role="dialog" aria-label="Following"', row: '', alice: '/alice/', bob: '/bob/' },
  { network: 'facebook', url: 'https://www.facebook.com/profile.php?id=123&sk=friends', main: 'role="main"', row: 'role="listitem"', alice: '/profile.php?id=12345', bob: '/bob' },
] as const;

for (const sample of cases) test(sample.network + ' flowers match mounted list accounts locally and open only on a trusted click', async () => {
  const window = new Window({ url: sample.url });
  const doc = window.document as unknown as Document;
  const handle = sample.network === 'facebook' ? '12345' : 'alice';
  doc.body.innerHTML = '<aside><a href="/outside">Outside</a></aside><main ' + sample.main + '><div ' + sample.row +
    '><a aria-hidden="true" href="' + sample.alice + '">A</a><span><a href="' + sample.alice + '">Alice</a></span></div><div ' + sample.row +
    '><a href="' + sample.bob + '">Bob</a></div></main>';
  const lookedUp: string[][] = [], opened: string[] = [];
  let available = true;
  const flowers = createFollowLinks(sample.network, async handles => { lookedUp.push(handles); return [handle]; },
    async handle => { opened.push(handle); if (!available) throw Error('revoked'); }, doc);
  try {
    flowers.scan();
    await new Promise(resolve => setImmediate(resolve));
    flowers.scan();
    assert.deepEqual(lookedUp, [[handle, 'bob']]);
    const flower = doc.querySelector('button')!;
    assert.ok(flower.querySelector('svg'));
    assert.equal(doc.querySelectorAll('button').length, 1);
    assert.equal(flower.getAttribute('aria-label'), 'Open @' + handle + '’s Nostr profile');
    assert.equal(doc.querySelector('a[href*="iris.to"]'), null);
    const click = () => {
      const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'isTrusted', { value: true });
      flower.dispatchEvent(event as unknown as Event);
    };
    flower.click();
    assert.deepEqual(opened, []);
    click(); click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, [handle]);
    available = false;
    click();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(doc.querySelector('[role="status"]')!.textContent!, /Could not verify/);
    flower.previousElementSibling!.setAttribute('href', sample.bob);
    click();
    assert.deepEqual(opened, [handle, handle]);
    flowers.scan();
    assert.equal(doc.querySelector('button,[role="status"]'), null);
    window.happyDOM.setURL(new URL('/home', sample.url).href);
    doc.querySelector('main')!.removeAttribute('role');
    flowers.scan();
    assert.equal(doc.querySelector('button'), null);
  } finally { flowers.reset(); await window.happyDOM.abort(); }
});

test('unrelated dialogs and stale or failed directory replies do not add flowers or retry in a loop', async () => {
  const window = new Window({ url: 'https://www.instagram.com/me/' });
  const doc = window.document as unknown as Document;
  doc.body.innerHTML = '<div role="dialog"><h2>Share</h2><a href="/alice/">Alice</a></div>';
  const pending = Promise.withResolvers<string[]>();
  let calls = 0;
  const flowers = createFollowLinks('instagram', async () => { if (++calls === 1) return pending.promise; throw Error('Disconnected'); }, async () => {}, doc);
  try {
    flowers.scan();
    assert.equal(calls, 0);
    doc.querySelector('h2')!.textContent = 'Following';
    flowers.scan(); flowers.reset(); flowers.scan();
    pending.resolve(['alice']);
    await new Promise(resolve => setImmediate(resolve));
    flowers.scan();
    assert.equal(calls, 2);
    assert.equal(doc.querySelector('button'), null);
  } finally { flowers.reset(); await window.happyDOM.abort(); }
});

test('Facebook All Friends uses the profile ID in a rail link and removes the flower after navigation', async () => {
  const window = new Window({ url: 'https://www.facebook.com/friends/list' });
  const doc = window.document as unknown as Document;
  doc.body.innerHTML = '<nav><a href="/friends/list/?profile_id=123">Alice</a><a href="/other">Other</a></nav><main></main>';
  const flowers = createFollowLinks('facebook', async handles => { assert.deepEqual(handles, ['123']); return handles; }, async () => {}, doc);
  try {
    flowers.scan();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.querySelector('nav button')?.getAttribute('aria-label'), 'Open @123’s Nostr profile');
    window.happyDOM.setURL('https://www.facebook.com/friends/requests');
    flowers.scan();
    assert.equal(doc.querySelector('button'), null);
  } finally { flowers.reset(); await window.happyDOM.abort(); }
});
