import type { Event } from 'nostr-tools/pure';
import type { Archive, Profile, SocialNetwork, TipTarget } from './types.ts';
import { profileFromEvent } from './profile.ts';
import { IDENTITY_KIND, checkXProof, xClaims, type XClaim } from './x-identity.ts';
import { isOwnEvent } from './model.ts';
import { isSocialHandle } from './social.ts';
import { facebookPermalink, facebookPostURL } from './facebook.ts';
import { instagramPermalink } from './instagram.ts';
import seed from './x-graph-seed.json' with { type: 'json' };
import legacy from './x-legacy-proofs.json' with { type: 'json' };

// This index is only a hint. X must still show the account's proof, and any newer NIP-39
// identity list supersedes it. No request to a directory server reveals which handles are viewed.
const legacyClaims = new Map<string, XClaim[]>();
for (const [handle, pubkey, proof] of legacy) {
  const claims = legacyClaims.get(handle) ?? [];
  claims.push({ handle, pubkey, proof, created_at: 0 });
  legacyClaims.set(handle, claims);
}

export interface DirectoryRow {
  pubkey: string;
  kind: number;
  created_at: number;
  id: string;
  handles: string[];
  claims: XClaim[];
  /** Absent on rows indexed before Facebook and Instagram proofs were supported. */
  socialProofs?: SocialProof[];
  /** From a kind 0 row, so profiles show without asking relays while you browse. */
  profile?: Profile;
}

interface SocialProof {
  network: SocialNetwork;
  handle: string;
  id: string;
  url: string;
}

// Accept a public proof post ID or permalink. Build the URL ourselves before fetching it.
function socialProofs(event: Event): SocialProof[] {
  const result: SocialProof[] = [];
  for (const [tag, identity, proof] of event.tags) {
    if (tag !== 'i' || !identity || !proof) continue;
    const match = /^(facebook|instagram):([^:]+)$/i.exec(identity);
    if (!match) continue;
    const network = match[1].toLowerCase() as SocialNetwork, handle = match[2].toLowerCase();
    if (!isSocialHandle(network, handle)) continue;
    if (network === 'facebook') {
      const id = /^(?:\d{1,25}|pfbid[a-z0-9]{8,100})$/i.test(proof) ? proof : facebookPermalink(proof, handle);
      if (id) result.push({ network, handle, id, url: facebookPostURL(handle, id) });
    } else {
      const id = /^[A-Za-z0-9_-]{1,32}$/.test(proof) ? proof : instagramPermalink(proof, handle);
      if (id) {
        const path = proof.includes('/') && new URL(proof).pathname.includes('/reel/') ? 'reel' : 'p';
        result.push({ network, handle, id, url: 'https://www.instagram.com/' + path + '/' + id + '/' });
      }
    }
  }
  return result;
}

// Two-hop owners projected from nostr-social-graph's checksum-pinned October 29 bootstrap.
export function directoryAuthors(owner: string, contacts?: Event) {
  const contactsKeys = (contacts?.tags ?? []).filter(([t, key]) => t === 'p' && /^[a-f0-9]{64}$/.test(key)).map(t => t[1]);
  return [...new Set([owner, ...contactsKeys, ...seed])];
}

export async function saveDirectory(db: Archive, events: Event[]) {
  const tx = db.transaction('xDirectory', 'readwrite');
  for (const event of events) {
    if (![0, IDENTITY_KIND].includes(event.kind) || !isOwnEvent(event, event.pubkey)) continue;
    const previous = await tx.store.get([event.pubkey, event.kind]);
    if (previous && (previous.created_at > event.created_at ||
        (previous.created_at === event.created_at && (previous.id < event.id ||
          (previous.id === event.id && previous.socialProofs !== undefined))))) continue;
    const { pubkey, kind, created_at, id } = event;
    const claims = xClaims(event);
    const proofs = socialProofs(event);
    const handles = [...claims.map(c => c.handle), ...proofs.map(p => p.network + ':' + p.handle)];
    const profile = kind === 0 ? profileFromEvent(event) : undefined;
    await tx.store.put({ pubkey, kind, created_at, id, claims, handles, socialProofs: proofs, ...(profile ? { profile } : {}) });
  }
  await tx.done;
}

export async function socialDirectoryMatch(db: Archive, network: SocialNetwork, handle: string) {
  const rows = await db.getAllFromIndex('xDirectory', 'handles', network + ':' + handle);
  let match: { pubkey: string; eventId: string; proof: SocialProof } | undefined;
  for (const row of rows) {
    if (row.kind === 0 && await db.getKey('xDirectory', [row.pubkey, IDENTITY_KIND])) continue;
    const proof = row.socialProofs?.find(p => p.network === network && p.handle === handle);
    if (!proof) continue;
    if (match && match.pubkey !== row.pubkey) return;
    match = { pubkey: row.pubkey, eventId: row.id, proof };
  }
  return match;
}

export async function directoryClaims(db: Archive, handle: string) {
  const rows = await db.getAllFromIndex('xDirectory', 'handles', handle);
  const claims: XClaim[] = [];
  for (const row of rows) {
    // A dedicated identity list, including an empty replacement, supersedes legacy profile tags.
    if (row.kind === 0 && await db.getKey('xDirectory', [row.pubkey, IDENTITY_KIND])) continue;
    claims.push(...row.claims.filter(c => c.handle === handle));
  }
  for (const claim of legacyClaims.get(handle) ?? []) {
    if (await db.getKey('xDirectory', [claim.pubkey, IDENTITY_KIND])) continue;
    if (!claims.some(c => c.pubkey === claim.pubkey && c.proof === claim.proof)) claims.push(claim);
  }
  return claims.sort((a, b) => BigInt(a.proof) > BigInt(b.proof) ? -1 : BigInt(a.proof) < BigInt(b.proof) ? 1 : 0);
}

// Once X confirms a newer proof, an unavailable or deleted proof cannot restore an old key.
export async function verifiedTarget(db: Archive, handle: string, check = checkXProof): Promise<TipTarget | undefined> {
  const key = ['xVerifiedProof', handle];
  const previous = (await db.get('meta', key)) as string[] | undefined;
  // Bound live X checks even when a handle attracts many competing claims.
  for (const claim of (await directoryClaims(db, handle)).slice(0, 4)) {
    if (previous && BigInt(claim.proof) < BigInt(previous[0])) break;
    if (!await check(claim)) continue;
    const tx = db.transaction('meta', 'readwrite');
    const latest = (await tx.store.get(key)) as string[] | undefined;
    if (latest && BigInt(claim.proof) < BigInt(latest[0])) return;
    await tx.store.put([claim.proof, claim.pubkey], key);
    await tx.done;
    return { proof: claim.proof, pubkey: claim.pubkey };
  }
}
