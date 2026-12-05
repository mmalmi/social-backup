(() => {
  const OWNER = 'npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm';
  const TREE = 'sites';
  const WEB_URL = 'https://iris.to';
  const { protocol, hostname, port, origin, pathname } = window.location;
  const host = (hostname || '').trim().toLowerCase();
  const proto = (protocol || 'https:').toLowerCase();
  const portSuffix = port ? `:${port}` : '';
  let isFramed = false;
  try {
    isFramed = window.top !== window;
  } catch {
    isFramed = true;
  }

  let href = null;
  let target = null;
  let clearNewTab = false;

  if (proto === 'htree:') {
    href = `htree://${OWNER}/${TREE}`;
    clearNewTab = true;
  } else if (host.endsWith('.sites.iris.localhost')) {
    href = `${proto}//sites.iris.localhost${portSuffix}/`;
    if (isFramed) target = '_top';
    clearNewTab = !isFramed;
  } else if (host === 'iris.localhost' || host.endsWith('.iris.localhost')) {
    href = `${proto}//${TREE}.${OWNER}.iris.localhost${portSuffix}/`;
    clearNewTab = true;
  } else if (host.endsWith('.hashtree.cc')) {
    href = WEB_URL;
    if (isFramed) target = '_top';
  } else if (
    origin &&
    origin !== 'null' &&
    /^\/(?:npub1[a-z0-9]+|nhash1[a-z0-9]+)\//i.test(pathname || '')
  ) {
    href = `${origin}/${OWNER}/${TREE}/index.html`;
    clearNewTab = true;
  }

  if (!href) return;

  for (const link of document.querySelectorAll('a[data-iris-toolkit-link]')) {
    link.setAttribute('href', href);
    if (target) {
      link.setAttribute('target', target);
      link.removeAttribute('rel');
    } else if (clearNewTab) {
      link.removeAttribute('target');
      link.removeAttribute('rel');
    }
  }
})();
