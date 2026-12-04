import { noteEncode, npubEncode } from 'nostr-tools/nip19';

const iris = 'https://social.iris.to/';
export const irisProfileURL = (pubkey: string) => iris + npubEncode(pubkey);
export const irisNoteURL = (eventId: string) => iris + noteEncode(eventId);
