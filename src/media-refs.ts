import type { Event } from 'nostr-tools/pure';
import type { MediaFile, MediaReference } from './types.ts';
import { parseBlossomURI } from 'nostr-tools/nipb7';

export const DEFAULT_BLOSSOM_SERVER = 'https://blossom.band';

const hashPattern = /^[a-f0-9]{64}$/;
const mediaPath =
  /\.(avif|gif|hei[cf]|jpe?g|png|svg|webp|m4a|mp3|oga|ogg|opus|wav|flac|mov|mp4|m4v|ogv|webm|pdf)$/i;
const posterPath = /^\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//;

export function httpsURL(value?: string) {
  try {
    if (!value) return;
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {
    /* A post can contain incomplete links. */
  }
}

export function blossomHash(url: URL) {
  return /\/([0-9a-f]{64})(?:\.[a-z0-9]+)?$/i.exec(url.pathname)?.[1].toLowerCase();
}

export function isBlossomFileURL(url: URL, hash: string) {
  return !url.username && !url.password && !url.search && !url.hash &&
    url.pathname.indexOf('/', 1) === -1 && blossomHash(url) === hash;
}

/** Only a matching file on this device establishes a local backup. A link alone does not. */
export function localMediaRef(ref: MediaReference, file: MediaFile | undefined): MediaReference {
  if (ref.sha256 || ref.invalidHash || !file || (ref.expected && ref.expected !== file.sha256) ||
      (ref.videoCapture && !file.mime.startsWith('video/'))) return ref;
  return { ...ref, sha256: file.sha256, status: ref.poster ? 'poster only' : 'saved', error: undefined, retryAt: undefined };
}

export function isLoopback(url: URL) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

export function blossomOrigin(value: string) {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('Use an HTTPS media backup server, or HTTP on localhost.');
  return url.origin;
}

export function mediaServers(conf: {blossomServer?: string; blossomServers?: string[]}) {
  return conf.blossomServers?.length ? conf.blossomServers : [conf.blossomServer || DEFAULT_BLOSSOM_SERVER];
}

export function publicMediaURL(value: string) {
  const url = httpsURL(value);
  if (!url) return false;
  // URL normalizes IP literals, including alternate IPv4 spellings and IPv4-mapped IPv6.
  const host = url.hostname.replace(/\.+$/, '');
  if (host.startsWith('[')) {
    // Global unicast only. Exclude special-use, documentation and transition prefixes.
    const [a, b] = host.slice(1, -1).split(':').map(part => parseInt(part || '0', 16));
    return a >= 0x2000 && a < 0x4000 && a !== 0x2002 &&
      !(a === 0x2001 && (b < 0x200 || b === 0xdb8)) && !(a === 0x3fff && b < 0x1000);
  }
  if (/^[\d.]+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 ||
        (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  return host.includes('.') && !/(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|arpa)$/.test(host);
}

/** Public file sources and the exact local mirrors chosen by the user are eligible for requests. */
export function mediaLocation(value: string, servers: readonly string[]) {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (publicMediaURL(value) || (servers.includes(url.origin) && !url.username && !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url))))) return url;
}

export function blossomCopyURL(value: string, server: string, hash?: string) {
  const url = mediaLocation(value, [server]);
  const found = url && blossomHash(url);
  return !!found && (!hash || found === hash);
}

// Record signed metadata before looking at bare URLs so a content link cannot
// bypass an advertised digest. Keep a separate reference for each signed event.
export function mediaReferences(event: Event, posters: string[] = []) {
  const refs = new Map<string, MediaReference>();
  function add(
    value: string | undefined,
    {
      digest,
      fallbacks = [],
      tagged = false,
      mime,
    }: { digest?: string; fallbacks?: string[]; tagged?: boolean; mime?: string } = {},
  ) {
    if (!value || refs.has(value)) return;
    const url = httpsURL(value);
    let addressHash,
      servers: string[] = [];
    if (url) {
      addressHash = blossomHash(url);
      if (
        !tagged &&
        !posters.includes(value) &&
        !addressHash &&
        !mediaPath.test(url.pathname) &&
        !(
          url.hostname === 'pbs.twimg.com' &&
          (/^\/media\//.test(url.pathname) || posterPath.test(url.pathname))
        )
      )
        return;
    } else {
      try {
        const blossom = parseBlossomURI(value);
        addressHash = blossom.sha256;
        servers = blossom.servers
          .map((s) => httpsURL(s.includes('://') ? s : 'https://' + s)?.origin)
          .filter((url): url is string => !!url);
      } catch {
        return;
      }
    }
    const expected = digest?.toLowerCase() || addressHash || undefined;
    const invalidHash =
      !!digest &&
      (!hashPattern.test(digest.toLowerCase()) || (!!addressHash && expected !== addressHash));
    const poster =
      posters.includes(value) ||
      (url?.hostname === 'pbs.twimg.com' && posterPath.test(url.pathname));
    refs.set(value, {
      eventId: event.id,
      url: value,
      expected,
      invalidHash,
      poster: !!poster,
      mime,
      fallbacks: fallbacks.filter((s) => httpsURL(s)),
      servers,
      status: 'pending',
    });
  }
  for (const [kind, ...fields] of event.tags) {
    if (kind !== 'imeta') continue;
    const values = (key: string) =>
      fields.filter((s) => s.startsWith(key + ' ')).map((s) => s.slice(key.length + 1));
    add(values('url')[0], {
      tagged: true,
      digest: values('x')[0],
      mime: values('m')[0],
      fallbacks: values('fallback'),
    });
  }
  if (event.kind === 1063) {
    const values = (key: string) => event.tags.filter((t) => t[0] === key).map((t) => t[1]);
    add(values('url')[0], {
      tagged: true,
      digest: values('x')[0],
      mime: values('m')[0],
      fallbacks: values('fallback'),
    });
  }
  // Repost content can be serialized JSON from another author.
  if (![6, 16].includes(event.kind)) {
    for (const match of event.content.matchAll(/(?:https:\/\/|blossom:)[^\s<>"'\x60]+/gi))
      add(match[0].replace(/[.,!?;:\])}]+$/, ''));
  }
  return [...refs.values()];
}
