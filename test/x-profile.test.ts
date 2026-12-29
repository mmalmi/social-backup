import test from 'node:test';
import assert from 'node:assert/strict';
import { publicXProfile, readPublicXProfile } from '../src/x-audience.ts';
import { profileContent } from '../src/accounts.ts';
import { publicProfileHTML } from './fixtures.ts';

test('the public X profile gives name, bio with full links, large avatar, banner and website', () => {
  const html = publicProfileHTML('Alice', {
    name: 'Alice & Co', bio: 'Shop: https://t.co/a', links: [['https://t.co/a', 'https://shop.example/']],
    avatar: 'https://pbs.twimg.com/profile_images/1/a_normal.png', banner: 'https://pbs.twimg.com/profile_banners/2/3',
    website: 'http://alice.example',
  });
  assert.deepEqual(publicXProfile(html, 'alice'), {
    name: 'Alice & Co',
    about: 'Shop: https://shop.example/',
    picture: 'https://pbs.twimg.com/profile_images/1/a_400x400.png',
    banner: 'https://pbs.twimg.com/profile_banners/2/3/1500x500',
    website: 'http://alice.example/',
  });
  // Another account's page, X's default avatar and a missing banner give nothing extra.
  assert.equal(publicXProfile(html, 'bob'), undefined);
  assert.deepEqual(publicXProfile(publicProfileHTML('bob', { name: 'Bob' }), 'bob'), { name: 'Bob' });
  assert.equal(publicXProfile('<html></html>', 'bob'), undefined);
});

test('the profile is read signed out from its own page', async () => {
  const page = (url: string) => {
    const response = new Response(publicProfileHTML('alice', { name: 'Alice' }), { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  let init: RequestInit | undefined;
  assert.deepEqual(await readPublicXProfile('alice', async (_, options) => ((init = options), page('https://x.com/alice'))), { name: 'Alice' });
  assert.equal(init?.credentials, 'omit');
  // A redirect, for example to a login page, is not the profile.
  assert.equal(await readPublicXProfile('alice', async () => page('https://x.com/i/flow/login')), undefined);
});

test('the profile falls back to signed-out UserByScreenName GraphQL when X disables SSR', async () => {
  const bearer = 'Bearer ' + 'C'.repeat(60);
  const entry = 'https://abs.twimg.com/x-web/x-web/entry-client-logged-out-p1.js';
  const startup = 'https://abs.twimg.com/x-web/x-web/assets/startup-p1.js';
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const href = String(input);
    calls.push(href.split('?')[0]);
    assert.equal(init?.credentials, 'omit');
    if (href === 'https://x.com/alice') {
      const html = `<!doctype html><script>const auth={"Authorization":"${bearer}"};</script><link rel="modulepreload" href="${entry}">` +
        `<script>window.__INITIAL_DATA__=${JSON.stringify({ appMetadata: { appVersion: 'p1' }, isSsrDisabled: true, routeChunkHrefs: [] })};</script>`;
      const res = new Response(html, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: href });
      return res;
    }
    if (href === entry) return new Response('import "./assets/startup-p1.js";');
    if (href === startup) return new Response('params:{id:`UserQueryId123`,metadata:{},name:`UserByScreenName`,operationKind:`query`,providedVariables:{__relay_internal__pv__loggedIn:a}}');
    if (href === 'https://api.x.com/1.1/guest/activate.json') return new Response(JSON.stringify({ guest_token: '777788889999' }));
    if (href.startsWith('https://api.x.com/graphql/UserQueryId123/UserByScreenName?')) {
      const vars = JSON.parse(new URL(href).searchParams.get('variables')!);
      assert.equal(vars.screenName, 'alice');
      assert.equal(vars.withIdentity, true);
      assert.equal(vars.__relay_internal__pv__loggedIn, false);
      return new Response(JSON.stringify({
        data: {
          user_result_by_screen_name: {
            result: {
              __typename: 'User',
              core: { name: 'Alice', screen_name: 'Alice' },
              avatar: { image_url: 'https://pbs.twimg.com/profile_images/1/a_normal.jpg' },
              banner: { image_url: 'https://pbs.twimg.com/profile_banners/1/2' },
              profile_bio: {
                description: 'Hi https://t.co/x',
                entities: {
                  description: { urls: [{ url: 'https://t.co/x', expanded_url: 'https://alice.example/' }] },
                  url: { urls: [{ expanded_url: 'https://site.example' }] },
                },
              },
            },
          },
        },
      }));
    }
    throw Error('Unexpected request: ' + href);
  };
  const expected = {
    name: 'Alice',
    about: 'Hi https://alice.example/',
    picture: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg',
    banner: 'https://pbs.twimg.com/profile_banners/1/2/1500x500',
    website: 'https://site.example/',
  };
  assert.deepEqual(await readPublicXProfile('alice', fetcher), expected);
  const before = calls.length;
  assert.deepEqual(await readPublicXProfile('alice', fetcher), expected);
  assert.equal(calls.length - before, 1);
});

test('a new profile publishes only public details with web addresses', () => {
  assert.deepEqual(profileContent({ name: ' Alice ', about: ' Hi ', picture: 'https://a.example/p.png', banner: '', website: 'http://alice.example' }),
    { name: 'Alice', about: 'Hi', picture: 'https://a.example/p.png', website: 'http://alice.example/' });
  assert.throws(() => profileContent({ name: '' }), /name/);
  assert.throws(() => profileContent({ name: 'Alice', about: 'nsec1' + 'q'.repeat(58) }), /secret key/);
  assert.throws(() => profileContent({ name: 'Alice', picture: 'http://a.example/p.png' }), /picture/);
  assert.throws(() => profileContent({ name: 'Alice', banner: 'https://127.0.0.1/p.png' }), /banner/);
  assert.throws(() => profileContent({ name: 'Alice', website: 'javascript:alert(1)' }), /website/);
  const activeSecret = 'a1'.repeat(32), mediaHash = 'b2'.repeat(32);
  for (const field of ['website', 'picture', 'banner'] as const) {
    for (const secret of ['nsec1abc', '%6Esec1abc', activeSecret])
      assert.throws(() => profileContent({ name: 'Alice', [field]: 'https://a.example/' + secret }, activeSecret), /secret key/);
    const url = 'https://a.example/' + mediaHash + '.jpg';
    assert.equal(profileContent({ name: 'Alice', [field]: url }, activeSecret)[field], url);
  }
});
