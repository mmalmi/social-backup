import type { Capture } from './types.ts';

const profile = /^\/([a-z\d_]{1,15})(?:\/(?:with_replies|media))?\/?$/i;
const status = /^\/([a-z\d_]{1,15})\/status\/(\d{1,20})\/?$/i;
const quoted = '[role="link"]:not(a),[data-testid="quoteTweet"]';
// X omits lang on emoji-only posts, but still preserves their whitespace.
const currentBody = 'div[dir="auto"][lang],[dir="auto"].whitespace-pre-wrap';
const bodySelector = '[data-testid="tweetText"],' + currentBody;

const articleSelector = 'article,[role="article"]';
const listRow = 'li,[role="listitem"],[data-testid="cellInnerDiv"]';
const boundarySelector = articleSelector + ',' + listRow;
const statusLinks = 'a[href*="/status/"]';
const coverLink = statusLinks + '[aria-hidden="true"]';
const controls = 'button,[role="button"],[role="group"],nav,menu,script';
const outsideHeader = bodySelector + ',p,' + controls;

function isByline(link: Element, handle: string) {
  return link.textContent?.trim().toLowerCase() === '@' + handle &&
    profileHandle(link.getAttribute('href') ?? '') === handle;
}

/** A plain timestamp link and a matching @handle must share a header. Never join two rows
 * or infer authorship from the profile being visited. The localized label is only an identity hint. */
function pairedHeader(link: Element, handle: string, boundary: Element | null) {
  const label = link.textContent?.trim() ?? '';
  if (!link.querySelector('time') && (!label || label.length > 40 || !/\p{Nd}/u.test(label) || /[@/]/.test(label))) return;
  for (let el = link.parentElement; el && el !== boundary; el = el.parentElement) {
    if (el.matches(articleSelector + ',' + listRow + ',main,body,ul,ol,[role="feed"],p') ||
        el.querySelectorAll(statusLinks).length !== 1) break;
    for (const byline of el.querySelectorAll('a[href]')) {
      if (isByline(byline, handle)) return el;
    }
  }
}

/** For otherwise unlabelled markup, accept one body alongside the header. Multiple text blocks
 * are ambiguous, so let the public original supply the text in that case. */
function siblingBody(header: Element, row: Element) {
  for (let branch: Element | null = header; branch && branch !== row; branch = branch.parentElement) {
    const candidates: Element[] = [];
    for (let next = branch.nextElementSibling; next; next = next.nextElementSibling) {
      if (!next.matches('div,p,span') || next.matches(quoted + ',' + controls) ||
          next.querySelector(controls + ',' + articleSelector + ',' + listRow + ',' + quoted)) continue;
      if (next.textContent?.trim()) candidates.push(next);
    }
    if (candidates.length) return candidates.length === 1 ? candidates[0] : undefined;
  }
}

/** X can mix articles, list rows and plain repeating containers on one page. */
export function postArticles(doc: ParentNode) {
  const rows = new Set<Element>();
  for (const node of doc.querySelectorAll(articleSelector + ',' + statusLinks)) {
    if (node.matches(articleSelector)) {
      if (!node.parentElement?.closest(articleSelector)) rows.add(node);
      continue;
    }
    if (node.closest(articleSelector) || node.closest(outsideHeader)) continue;
    const post = status.exec(xPath(node.getAttribute('href')));
    if (!post) continue;
    const item = node.closest(listRow);
    if (item) {
      if (item.querySelector(articleSelector) || item.parentElement?.closest(listRow)) continue;
      const wrapper = item.firstElementChild;
      rows.add(item.childElementCount === 1 && wrapper?.matches('[role="link"]') ? wrapper : item);
    } else if (!node.closest(quoted)) {
      const header = pairedHeader(node, post[1].toLowerCase(), null);
      const row = header?.parentElement;
      if (header && row && !row.matches('main,body,ul,ol,[role="feed"]') &&
          row.querySelectorAll(statusLinks).length === 1 && siblingBody(header, row)) rows.add(row);
    }
  }
  return [...rows];
}

/** A Replies list item can hold a whole conversation. Each role=article owns its
 * presentational article, but never a quoted card or the next row. */
export function belongsToPost(article: Element, node: Element) {
  if (!article.contains(node)) return false;
  const card = node.closest(quoted);
  if (card !== article && article.contains(card)) return false;
  const inner = node.closest(boundarySelector);
  if (!inner || inner === article || !article.contains(inner)) return true;
  return article.matches('[role="article"]') && inner.matches('article') &&
    inner.parentElement?.closest(boundarySelector) === article &&
    (inner.matches('[role="none"],[role="presentation"]') || !!article.querySelector(':scope > ' + coverLink));
}
function own(article: Element, selector: string) {
  return Array.from(article.querySelectorAll(selector)).find(node => belongsToPost(article, node));
}
export function articleText(article: Element, header?: Element) {
  return own(article, '[data-testid="tweetText"]') ?? own(article, currentBody) ??
    (header && siblingBody(header, article));
}
/** Prefer the timestamp. X also overlays the row with an empty permalink.
 * If the timestamp disappears, require a matching byline outside the body. */
export function articlePost(article: Element): {
  author: string; id: string; link: Element; time: Element | null; header?: Element;
} | undefined {
  let cover, fallback, timestamp;
  for (const link of article.querySelectorAll(statusLinks)) {
    const match = status.exec(xPath(link.getAttribute('href')));
    if (!match || !belongsToPost(article, link) || article.contains(link.closest(outsideHeader))) continue;
    const time = link.querySelector('time');
    const post = { author: match[1].toLowerCase(), id: match[2], link, time };
    if (link.matches(coverLink) && !link.textContent?.trim() && !time) {
      if (cover) return;
      cover = post;
      continue;
    }
    if (time || link.hasAttribute('data-base-ui-tooltip-trigger')) {
      if (timestamp && (post.author !== timestamp.author || post.id !== timestamp.id)) return;
      timestamp = post;
      continue;
    }
    const header = pairedHeader(link, post.author, article);
    if (header) fallback = fallback === undefined ? { ...post, header } : null;
  }
  const identified = timestamp ?? fallback;
  if (!cover) return identified ?? undefined;
  if (identified) return cover.author === identified.author && cover.id === identified.id ? identified : undefined;
  if (fallback === null) return;
  for (const link of article.querySelectorAll('a[href]')) {
    if (isByline(link, cover.author) && belongsToPost(article, link) &&
        !article.contains(link.closest(outsideHeader))) return cover;
  }
}
/** Read machine time, never the localized label. The server renders a formatter beside its target link.
 * Client-rendered rows can omit the script. Modern Snowflake IDs still carry the exact creation time. */
export function articleMillis(post: NonNullable<ReturnType<typeof articlePost>>) {
  const datetime = post.time?.getAttribute('datetime');
  if (datetime) return Date.parse(datetime);
  const script = post.link.nextElementSibling;
  if (post.link.id && script?.tagName === 'SCRIPT') {
    const formatter = /__xClientTextFormatters\?\.run\("([^"]+)",\s*"format(?:RelativePast|Full)Timestamp",\s*\{\s*"timestamp":\s*(\d{1,13})\b/.exec(script.textContent ?? '');
    if (formatter?.[1] === post.link.id) return Number(formatter[2]);
  }
  // Small sequential IDs predate Snowflakes and encode no date.
  if (post.id.length >= 15) return Number((BigInt(post.id) >> 22n) + 1288834974657n);
  return NaN;
}
function xPath(value?: string | null) {
  try {
    if (!value) return '';
    const url = new URL(value, 'https://x.com');
    return url.origin === 'https://x.com' ? url.pathname : '';
  } catch {
    return '';
  }
}
export function profileHandle(url?: string) {
  return profile.exec(xPath(url))?.[1].toLowerCase();
}
export function xPermalink(value: string) {
  try {
    const url = new URL(value, 'https://x.com');
    if (!['x.com','www.x.com','twitter.com','www.twitter.com'].includes(url.hostname) ||
        !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return;
    const match = status.exec(url.pathname);
    if (match) {
      const author = match[1].toLowerCase(), id = match[2];
      return {author, id, url: 'https://x.com/' + author + '/status/' + id};
    }
  } catch { /* Incomplete permalink. */ }
}
function bodyText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  if (element.tagName === 'BR') return '\n';
  if (element.tagName === 'IMG') return element.getAttribute('alt') || '';
  if (element.getAttribute?.('aria-hidden') === 'true') return '';
  if (element.tagName === 'A') {
    const url = element.getAttribute('title') || element.getAttribute('href');
    const postLink = url && xPermalink(url);
    if (postLink) return postLink.url;
    if (url && /^https?:\/\//i.test(url) && !/^https?:\/\/x\.com\//i.test(url)) return url;
  }
  return Array.from(node.childNodes, bodyText).join('');
}
/** IDs of the account's own posts on any X page whose text passes `isProof`, such as the home timeline right after posting. */
export function proofPostIds(doc: Document, handle: string, isProof: (text: string) => boolean) {
  const ids: string[] = [];
  for (const article of postArticles(doc)) {
    const post = articlePost(article);
    if (post?.author !== handle) continue;
    const text = articleText(article, post.header);
    if (text && isProof(bodyText(text))) ids.push(post.id);
  }
  return ids;
}
export function capturePosts(doc: Document, url: string, handle?: string): Capture[] {
  if (!handle || profileHandle(url) !== handle) return [];
  const posts = [];
  for (const article of postArticles(doc)) {
    const post = articlePost(article);
    if (post?.author !== handle) continue;
    const millis = articleMillis(post);
    if (!Number.isSafeInteger(millis) || millis < 1000 || millis > Date.now() + 300000) continue;
    const truncated = !!article.querySelector('[data-testid="tweet-text-show-more-link"]');
    const audience = article.querySelector(
      '[data-testid="icon-lock"],[data-testid="protectedIcon"],[data-testid="superFollowsLabel"],' +
      '[data-testid="exclusiveTweetLabel"],[data-testid="trustedFriendsTweetBanner"],' +
      '[aria-label*="protected account" i],[aria-label*="subscriber-only" i],[aria-label*="subscribers only" i]',
    );
    const text = articleText(article, post.header);
    const content = text && bodyText(text).trim();
    const timestamp = Math.floor(millis / 1000);
    const attachments = [],
      posters = [];
    const photos = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"]')).filter(
      node => belongsToPost(article, node),
    );
    const readyPhotos = new Set<Element>();
    for (const img of article.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
      '[data-testid="tweetPhoto"] img,img[src^="https://pbs.twimg.com/media/"],video',
    )) {
      if (!belongsToPost(article, img)) continue;
      try {
        if (img.tagName === 'VIDEO') {
          const urls = [
            img.currentSrc,
            img.getAttribute('src'),
            ...Array.from(img.querySelectorAll('source[src]'), (s) => s.getAttribute('src')),
          ];
          const video = urls.find(
            (s) => s && /^https:\/\/video\.twimg\.com\/[^?#]*\.mp4(?:[?#]|$)/i.test(s),
          );
          if (video) {
            attachments.push(video);
            const photo = img.closest('[data-testid="tweetPhoto"]');
            if (photo) readyPhotos.add(photo);
            continue;
          }
        }
        const imageSource = img.getAttribute('poster') || img.getAttribute('src');
        if (!imageSource) continue;
        const url = new URL(imageSource);
        if (url.protocol === 'https:' && url.hostname === 'pbs.twimg.com') {
          attachments.push(url.href);
          const photo = img.closest('[data-testid="tweetPhoto"]');
          if (photo) readyPhotos.add(photo);
          if (img.tagName === 'VIDEO') posters.push(url.href);
        }
      } catch {
        /* An image can be present before its source loads. */
      }
    }
    // X sometimes mounts the text one frame before its photo source. Wait for
    // the attachment before committing the immutable signed copy.
    if (photos.some(photo => !readyPhotos.has(photo))) continue;
    const parts = [content, ...new Set(attachments)].filter(Boolean);
    const card = article.querySelector('[data-testid="quoteTweet"]') ??
      Array.from(article.querySelectorAll('div[role="link"]')).find(el =>
        el.querySelector('[data-testid="User-Name"], [data-testid="tweetText"], a[href*="/status/"], time'));
    const quote = card && Array.from(card.querySelectorAll('a[href]')).map(a => xPermalink(a.getAttribute('href')!)).find(Boolean);
    if (quote && quote.id !== post.id && !content?.includes(quote.url)) parts.push(quote.url);
    // Nothing readable means X's page changed or the post is still loading. Its permalink stands in, marked
    // truncated, so the background takes the public original's text or leaves the post out.
    const unreadable = !parts.length;
    if (unreadable) parts.push('https://x.com/' + handle + '/status/' + post.id);
    posts.push({
      id: post.id,
      author: handle,
      ...(card ? {hasQuoteCard:true} : {}),
      ...(truncated || unreadable ? {truncated:true} : {}),
      ...(audience ? { visibility: 'private' as const } : {}),
      time: timestamp,
      ...(millis % 1000 ? { timeMs: millis } : {}),
      ...(posters.length ? { posters } : {}),
      text: parts.join('\n\n'),
    });
  }
  return posts;
}

const following = /^\/([a-z\d_]{1,15})\/following\/?$/i;
/** The handle whose following list this page shows. */
export function followingHandle(url?: string) {
  return following.exec(xPath(url))?.[1].toLowerCase();
}
/** Exact count from the configured profile. Abbreviations such as 1.2K are deliberately left unknown. */
export function followingTotal(doc: Document, url: string, handle?: string) {
  if (!handle || (profileHandle(url) !== handle && followingHandle(url) !== handle)) return;
  for (const link of doc.querySelectorAll('[data-testid="primaryColumn"] a[href]')) {
    if (followingHandle(link.getAttribute('href') ?? '') !== handle ||
        link.closest('article, [data-testid="UserCell"]')) continue;
    const values = Array.from(link.querySelectorAll('[title], span'))
      .flatMap(node => [node.getAttribute('title'), node.textContent]);
    for (const value of values) {
      const text = value?.trim();
      if (!text || !/^(?:\d+|\d{1,3}(?:[,\.\s]\d{3})+)$/.test(text)) continue;
      const count = Number(text.replace(/[,\.\s]/g, ''));
      if (Number.isSafeInteger(count) && count >= 0) return count;
    }
  }
}
/** Handles listed on the user's own following page, not suggestions elsewhere on the page. */
export function captureFollows(doc: Document, url: string, handle?: string) {
  if (!handle || followingHandle(url) !== handle) return [];
  const found = new Set<string>();
  for (const cell of doc.querySelectorAll('[data-testid="primaryColumn"] [data-testid="UserCell"]')) {
    const link = Array.from(cell.querySelectorAll('a[href]'))
      .map((a) => profileHandle(a.getAttribute('href') ?? undefined))
      .find(Boolean);
    if (link && link !== handle) found.add(link);
  }
  return [...found];
}
