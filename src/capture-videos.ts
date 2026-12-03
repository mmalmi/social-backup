import type { IDBPTransaction, StoreNames } from 'idb';
import type { Archive, ArchiveSchema, Capture, MediaReference, Settings, SocialCapture } from './types.ts';

// Keep the verified attachment separate from arbitrary links in the caption.
// The source reference also lets us recover media when an older note is seen again.
export async function rememberVideos(
  tx: IDBPTransaction<ArchiveSchema, ArrayLike<StoreNames<ArchiveSchema>>, 'readwrite'>,
  key: string, post: Capture | SocialCapture,
) {
  const refs = tx.objectStore('mediaRefs');
  const videos = new Set(post.visibility === 'public' ? post.videos : []);
  const previous = await refs.getAll(IDBKeyRange.bound([key], [key, []]));
  for (const ref of previous) {
    if (ref.videoCapture && !videos.has(ref.url)) {
      delete ref.videoCapture;
      await refs.put(ref);
    }
  }
  for (const url of videos) {
    const ref = previous.find(row => row.url === url);
    if (ref?.sha256 && !ref.videoCapture && !(await tx.objectStore('mediaFiles').get(ref.sha256))?.mime.startsWith('video/')) {
      delete ref.sha256;
      ref.status = 'pending';
    }
    if (ref?.status === 'unavailable' && !ref.retryAt) {
      ref.status = 'pending';
      delete ref.error;
    }
    await refs.put({
      eventId: key, url, servers: [], fallbacks: [], invalidHash: false, poster: false, status: 'pending',
      ...ref, videoCapture: { network: 'source' in post ? post.source : 'x', author: post.author },
    });
  }
}

export async function activeVideoRefs(db: Archive, settings: Settings, refs: MediaReference[]) {
  const active = [];
  const tx = db.transaction(['sources', 'drafts', 'heldEvents']);
  for (const ref of refs) {
    const capture = ref.videoCapture;
    if (!capture) continue;
    const account = capture.network === 'x' ? settings : settings.social?.[capture.network];
    if (!account?.capture || account.handle !== capture.author) continue;
    const draft = await tx.objectStore('drafts').get(ref.eventId);
    if (draft?.visibility === 'public' && draft.author === capture.author && draft.videos?.includes(ref.url)) {
      active.push(ref);
      continue;
    }
    const id = await tx.objectStore('sources').get(ref.eventId);
    if (!id || await tx.objectStore('heldEvents').getKey(id)) continue;
    // The verified permalink identifies the old post even if its signed text only linked to X.
    active.push(ref);
  }
  return active;
}
