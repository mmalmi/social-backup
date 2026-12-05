import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { createSiteReleasePlan, runSiteRelease } from '../website/release-site.mjs';

const gatePath = fileURLToPath(import.meta.url);

test('the homepage shows the package version alongside the matching browser downloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'social-backup-site-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['dist', 'ui', 'website/public']) await mkdir(join(root, dir), { recursive: true });
  await copyFile(new URL('../website/public/index.html', import.meta.url), join(root, 'website/public/index.html'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '1.20.3' }));
  await writeFile(join(root, 'ui/icon.svg'), '<svg/>');
  const browsers = ['chrome', 'firefox', 'safari'];
  for (const browser of browsers) await writeFile(join(root, `dist/social-backup-${browser}.zip`), browser);

  execFileSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/build-site.ts', import.meta.url))], { cwd: root });
  const site = join(root, 'website/dist');
  const { document } = parseHTML(await readFile(join(site, 'index.html'), 'utf8'));
  assert.match(document.querySelector('.hero').textContent, /\bVersion 1\.20\.3\b/);
  assert.match(document.querySelector('#install').textContent, /\bVersion 1\.20\.3\b/);
  const toolkitLink = document.querySelector('footer a[data-iris-toolkit-link]');
  assert.equal(toolkitLink?.getAttribute('href'), 'https://iris.to');
  assert.equal(toolkitLink?.textContent?.trim(), 'Iris: The Freedom Toolkit');
  const scriptSrc = await readFile(new URL('../website/public/iris-toolkit-link.js', import.meta.url), 'utf8');
  const runScript = (location, isFramed = false) => {
    const dom = parseHTML('<footer><a href="https://iris.to" data-iris-toolkit-link target="_blank" rel="noopener">Iris: The Freedom Toolkit</a></footer>');
    const win = { location };
    win.top = isFramed ? {} : win;
    new Function('window', 'document', scriptSrc)(win, dom.document);
    const a = dom.document.querySelector('a[data-iris-toolkit-link]');
    return { href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') };
  };
  const owner = 'npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm';
  assert.deepEqual(runScript({ protocol: 'https:', hostname: 'socialbackup.org', port: '', origin: 'https://socialbackup.org', pathname: '/' }), {
    href: 'https://iris.to',
    target: '_blank',
    rel: 'noopener',
  });
  assert.deepEqual(
    runScript({ protocol: 'http:', hostname: `nostr-backup-site.${owner}.iris.localhost`, port: '17321', origin: `http://nostr-backup-site.${owner}.iris.localhost:17321`, pathname: '/' }),
    { href: `http://sites.${owner}.iris.localhost:17321/`, target: null, rel: null },
  );
  assert.deepEqual(
    runScript({ protocol: 'htree:', hostname: owner, port: '', origin: 'null', pathname: '/nostr-backup-site' }),
    { href: `htree://${owner}/sites`, target: null, rel: null },
  );
  assert.deepEqual(
    runScript({ protocol: 'https:', hostname: 'abc123.hashtree.cc', port: '', origin: 'https://abc123.hashtree.cc', pathname: '/htree/' }, true),
    { href: 'https://iris.to', target: '_top', rel: null },
  );
  const links = [...document.querySelectorAll('#install a[download]')];
  assert.equal(links.length, browsers.length);
  for (const browser of browsers) {
    const link = links.find(link => link.textContent.toLowerCase().includes(browser));
    const href = `./downloads/social-backup-${browser}-1.20.3.zip`;
    assert.equal(link?.getAttribute('href'), href);
    assert.equal(await readFile(join(site, href), 'utf8'), browser);
  }
});

test('both website release paths retain the wallet gate and website build before native verification', () => {
  for (const deploy of [false, true]) {
    const steps = createSiteReleasePlan({ deploy, gatePath });
    assert.deepEqual(steps.map(step => step.id), deploy ? ['test', 'build', 'publish', 'deploy'] : ['test', 'build', 'publish']);
    assert.deepEqual(steps[0].command, ['pnpm', 'test:release']);
    assert.deepEqual(steps[1].command, ['pnpm', 'run', 'build:site']);
    assert.deepEqual(steps[2].command, [
      process.execPath, gatePath, '--dist', steps[2].cwd,
      '--tree', 'nostr-backup-site', '--htree', process.env.HTREE_BIN || 'htree',
    ]);
  }
});

test('live website release requires the native runner while dry-run remains available', () => {
  assert.throws(() => createSiteReleasePlan({ gatePath: '' }), /IRIS_NATIVE_RELEASE_GATE/);
  assert.equal(createSiteReleasePlan({ dryRun: true, gatePath: '' })[2].command[1], '$IRIS_NATIVE_RELEASE_GATE');
});

test('Cloudflare deploy is blocked if native verification fails or only returns a candidate', async () => {
  const success = { status: 0, stdout: '', stderr: '' };
  for (const rejected of [
    { status: 1, stdout: '', stderr: '' },
    { status: 0, stdout: 'url: nhash1ace\npublished: npub1example/nostr-backup-site-candidate-abcdef123456', stderr: '' },
  ]) {
    const seen = [];
    await assert.rejects(runSiteRelease({ deploy: true, gatePath }, async step => {
      seen.push(step.id);
      return step.id === 'publish' ? rejected : success;
    }));
    assert.deepEqual(seen, ['test', 'build', 'publish']);
  }
});
