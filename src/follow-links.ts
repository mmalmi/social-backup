import { FLOWER } from './flower.ts';
import { socialProfile } from './social.ts';
import type { SocialNetwork } from './types.ts';
import { profileHandle } from './x.ts';

type Network = 'x' | SocialNetwork;
type Row = { link: HTMLAnchorElement; handle: string };
const listTitle = /^(?:following|followers|friends|all friends)(?:\s*[·(]?\s*[\d,.]+\)?)?$/i;
const friendsHub = /^\/friends\/list\/?$/;
const facebookTab = /^(?:friends(?:_following|_followers|_all)?|following|followers)$/;

function listRoot(doc: Document, network: Network) {
  const { pathname, searchParams } = new URL(doc.location.href);
  const main = 'main, [role="main"]';
  if (network === 'x') {
    if (/^\/\w{1,15}\/(?:following|followers|verified_followers|followers_you_follow)\/?$/i.test(pathname))
      return doc.querySelector('[data-testid="primaryColumn"]') ?? doc.querySelector(main);
    return;
  }
  const listPath = network === 'instagram' ? /^\/[\w.]+\/(?:following|followers)\/?$/i.test(pathname) :
    /^\/(?:[\w.]+|people\/[^/]+\/\d+)\/(?:friends(?:_following|_followers|_all)?|following|followers)\/?$/i.test(pathname) ||
    friendsHub.test(pathname) || (/^\/[\w.]+\/?$/.test(pathname) && facebookTab.test(searchParams.get('sk') ?? ''));
  if (!listPath && !socialProfile(network, doc.location.href)) return;
  const dialog = doc.querySelector('[role="dialog"], dialog[open]');
  if (dialog) {
    const title = dialog.getAttribute('aria-label') || doc.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent ||
      dialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent;
    if (listPath || listTitle.test(title?.trim() ?? '')) return dialog;
    return;
  }
  if (listPath) return network === 'facebook' && friendsHub.test(pathname) ? doc.body : doc.querySelector(main);
}

function profileFor(link: HTMLAnchorElement, network: Network) {
  const url = link.href;
  if (network === 'x') return profileHandle(url);
  const handle = socialProfile(network, url);
  if (handle && network === 'instagram' && !/^\/[\w.]+\/?$/.test(new URL(url).pathname)) return;
  return handle;
}

function listRows(root: Element, network: Network): Row[] {
  const rows: Row[] = [];
  if (network === 'x') {
    for (const cell of root.querySelectorAll('[data-testid="UserCell"], [role="listitem"]')) {
      const link = Array.from(cell.querySelectorAll<HTMLAnchorElement>('a[href]')).find(link =>
        link.textContent?.trim() && !link.closest('[aria-hidden="true"]') && profileFor(link, network));
      if (link) rows.push({ link, handle: profileFor(link, network)! });
    }
    return rows;
  }
  const isDialog = root.matches('[role="dialog"],dialog');
  const hub = network === 'facebook' && friendsHub.test(root.ownerDocument.location.pathname);
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (!link.textContent?.trim() || link.closest('[aria-hidden="true"], header, article, [role="feed"]')) continue;
    // On Facebook's All Friends screen, the list itself can be a navigation rail.
    if (hub && link.origin === root.ownerDocument.location.origin && friendsHub.test(link.pathname)) {
      const id = new URL(link.href).searchParams.get('profile_id');
      if (id && /^\d{1,25}$/.test(id)) rows.push({ link, handle: id });
      continue;
    }
    if (link.closest('nav, aside, [role="navigation"]')) continue;
    const handle = profileFor(link, network);
    if (!handle) continue;
    // Outside a list or dialog, distinguish a person's row from a profile header or a sidebar link.
    if (!isDialog && !link.closest('li, [role="listitem"]')) {
      let box = link.parentElement, found = false;
      for (let depth = 0; box && box !== root && depth < 6; depth++, box = box.parentElement) {
        const avatar = box.querySelector<HTMLAnchorElement>('a[href]:has(img), a[href]:has(svg image)');
        if (avatar && profileFor(avatar, network) === handle) { found = true; break; }
      }
      if (!found) continue;
    }
    rows.push({ link, handle });
  }
  // Some layouts link the avatar initials and the name separately. Prefer the account's name.
  const byHandle = new Map<string, Row>();
  for (const row of rows) {
    const previous = byHandle.get(row.handle);
    if (!previous || previous.link.tabIndex < 0 || previous.link.querySelector('img, svg')) byHandle.set(row.handle, row);
  }
  return [...byHandle.values()];
}

function placeFlower(link: HTMLAnchorElement, button: HTMLButtonElement) {
  const parent = link.parentElement!;
  const style = link.ownerDocument.defaultView!.getComputedStyle(parent);
  const ownLine = parent.childElementCount === 1 && style.display.includes('flex') && style.flexDirection === 'column';
  const { flexDirection, alignItems } = parent.style;
  if (ownLine) {
    parent.style.flexDirection = 'row';
    parent.style.alignItems = 'center';
  }
  link.after(button);
  return () => {
    button.remove();
    if (ownLine) {
      if (parent.style.flexDirection === 'row') parent.style.flexDirection = flexDirection;
      if (parent.style.alignItems === 'center') parent.style.alignItems = alignItems;
    }
  };
}

export function createFollowLinks(network: Network, lookup: (handles: string[]) => Promise<string[]>,
                                  open: (handle: string) => Promise<void>, doc: Document = document) {
  const cache = new Map<string, { known: boolean; until: number }>();
  const marks = new Map<HTMLAnchorElement, { handle: string; button: HTMLButtonElement; remove: () => void }>();
  let generation = 0, looking = false, notice: HTMLElement | undefined;
  function reset() {
    generation++;
    looking = false;
    cache.clear();
    for (const mark of marks.values()) mark.remove();
    marks.clear();
    notice?.remove();
  }
  function scan() {
    const root = listRoot(doc, network);
    const rows = root ? listRows(root, network) : [];
    const visible = new Map(rows.map(row => [row.link, row.handle]));
    for (const [link, mark] of marks) {
      if (visible.get(link) === mark.handle && cache.get(mark.handle)?.known && mark.button.previousElementSibling === link) continue;
      mark.remove();
      marks.delete(link);
    }
    for (const { link, handle } of rows) {
      if (!cache.get(handle)?.known || marks.has(link)) continue;
      const button = doc.createElement('button');
      button.type = 'button';
      button.title = 'Open @' + handle + '’s Nostr profile';
      button.setAttribute('aria-label', button.title);
      button.style.cssText = 'display:inline-flex;vertical-align:middle;align-items:center;justify-content:center;flex:none;' +
        'width:24px;height:24px;margin-inline-start:3px;padding:2px;border:0;border-radius:50%;background:transparent;cursor:pointer';
      button.innerHTML = FLOWER;
      button.addEventListener('click', async event => {
        if (!event.isTrusted || button.disabled || button.previousElementSibling !== link) return;
        event.preventDefault();
        event.stopPropagation();
        const current = listRoot(doc, network);
        if (!current || !listRows(current, network).some(row => row.link === link && row.handle === handle)) return;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        button.style.opacity = '.55';
        button.style.cursor = 'progress';
        notice?.remove();
        try { await open(handle); }
        catch {
          if (marks.get(link)?.button === button && button.isConnected) {
            notice = doc.createElement('span');
            notice.setAttribute('role', 'status');
            notice.textContent = 'Could not verify this Nostr profile.';
            button.after(notice);
          }
        } finally {
          button.disabled = false;
          button.removeAttribute('aria-busy');
          button.style.removeProperty('opacity');
          button.style.cursor = 'pointer';
        }
      });
      marks.set(link, { button, handle, remove: placeFlower(link, button) });
    }
    if (notice && ![...marks.values()].some(mark => mark.button.nextElementSibling === notice)) notice.remove();
    if (!rows.length || looking) return;
    const now = Date.now();
    const unknown = [...new Set(visible.values())].filter(handle => (cache.get(handle)?.until ?? 0) <= now).slice(0, 50);
    if (!unknown.length) return;
    const active = generation;
    looking = true;
    void lookup(unknown).catch(() => []).then(matches => {
      if (active !== generation) return;
      looking = false;
      const known = new Set(matches);
      for (const handle of unknown) cache.set(handle, { known: known.has(handle), until: Date.now() + 60000 });
      if (cache.size > 2000) {
        const mounted = new Set(visible.values());
        for (const handle of cache.keys()) if (!mounted.has(handle)) cache.delete(handle);
      }
      scan();
    });
  }
  return { scan, reset };
}
