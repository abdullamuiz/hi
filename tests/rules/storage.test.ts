import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import { getBytes, ref, uploadBytes, type FirebaseStorage } from 'firebase/storage';

let env: RulesTestEnvironment;
const ROOM = 'sroom';
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const st = (uid: string) => env.authenticatedContext(uid).storage() as unknown as FirebaseStorage;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-drops',
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 },
    storage: { rules: readFileSync('storage.rules', 'utf8'), host: '127.0.0.1', port: 9199 },
  });
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'rooms', ROOM), { owner: 'alice', ownerName: 'A', members: ['alice', 'bob'], invites: ['bob@example.com'], createdAt: new Date() });
  });
});
afterAll(async () => { await env?.cleanup(); });

describe('photo storage', () => {
  it('a member uploads into their own folder; the partner can read it', async () => {
    const path = `rooms/${ROOM}/photos/alice/p1.jpg`;
    await assertSucceeds(uploadBytes(ref(st('alice'), path), jpeg, { contentType: 'image/jpeg' }));
    await assertSucceeds(getBytes(ref(st('bob'), path)));
    await assertFails(getBytes(ref(st('eve'), path)));
  });

  it('rejects uploads into someone else\'s folder, non-images, and outsiders', async () => {
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/photos/bob/x.jpg`), jpeg, { contentType: 'image/jpeg' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/photos/alice/x.jpg`), jpeg, { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(st('eve'), `rooms/${ROOM}/photos/eve/x.jpg`), jpeg, { contentType: 'image/jpeg' }));
  });

  it('rejects files over 5 MB', async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/photos/alice/big.jpg`), big, { contentType: 'image/jpeg' }));
  });
});

describe('voice storage', () => {
  const audio = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
  it('a member uploads a voice note into their own folder; the partner can read it', async () => {
    const path = `rooms/${ROOM}/voice/alice/v1.webm`;
    await assertSucceeds(uploadBytes(ref(st('alice'), path), audio, { contentType: 'audio/webm' }));
    await assertSucceeds(uploadBytes(ref(st('alice'), `rooms/${ROOM}/voice/alice/v2.m4a`), audio, { contentType: 'audio/mp4' }));
    await assertSucceeds(getBytes(ref(st('bob'), path)));
    await assertFails(getBytes(ref(st('eve'), path)));
  });

  it('rejects other folders, other file types, outsiders and big files', async () => {
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/voice/bob/x.webm`), audio, { contentType: 'audio/webm' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/voice/alice/x.mp3`), audio, { contentType: 'audio/mpeg' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/voice/alice/y.webm`), audio, { contentType: 'image/jpeg' }));
    await assertFails(uploadBytes(ref(st('eve'), `rooms/${ROOM}/voice/eve/x.webm`), audio, { contentType: 'audio/webm' }));
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/voice/alice/big.webm`), big, { contentType: 'audio/webm' }));
  });
});

describe('video storage', () => {
  const clip = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
  it('a member uploads a clip and its poster into their own folder; the partner can read them', async () => {
    const path = `rooms/${ROOM}/videos/alice/c1.mp4`;
    await assertSucceeds(uploadBytes(ref(st('alice'), path), clip, { contentType: 'video/mp4' }));
    await assertSucceeds(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/c2.webm`), clip, { contentType: 'video/webm' }));
    await assertSucceeds(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/c1_p.jpg`), clip, { contentType: 'image/jpeg' }));
    await assertSucceeds(getBytes(ref(st('bob'), path)));
    await assertFails(getBytes(ref(st('eve'), path)));
  });
  it('rejects other folders, wrong types, outsiders and clips over 25 MB', async () => {
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/bob/x.mp4`), clip, { contentType: 'video/mp4' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/x.mp4`), clip, { contentType: 'image/jpeg' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/x.avi`), clip, { contentType: 'video/x-msvideo' }));
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/x_p.jpg`), clip, { contentType: 'video/mp4' }));
    await assertFails(uploadBytes(ref(st('eve'), `rooms/${ROOM}/videos/eve/x.mp4`), clip, { contentType: 'video/mp4' }));
    const big = new Uint8Array(25 * 1024 * 1024 + 1);
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/videos/alice/big.mp4`), big, { contentType: 'video/mp4' }));
  });
});

describe('thumbnails and view-once photos', () => {
  it('a thumbnail sits next to the photo and reads like it', async () => {
    const path = `rooms/${ROOM}/photos/alice/p9_t.jpg`;
    await assertSucceeds(uploadBytes(ref(st('alice'), path), jpeg, { contentType: 'image/jpeg' }));
    await assertSucceeds(getBytes(ref(st('bob'), path)));
  });

  it('only the recipient can open a view-once photo, and only while views are left', async () => {
    const msg = (extra: object) => env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'rooms', ROOM, 'tabs', 'general', 'messages', 'once1'), {
        uid: 'alice', kind: 'photo', text: '', viewLimit: 1, photo: { path: `rooms/${ROOM}/once/alice/general/once1.jpg`, width: 1, height: 1 }, ...extra,
      });
    });
    const path = `rooms/${ROOM}/once/alice/general/once1.jpg`;
    await msg({});
    await assertFails(uploadBytes(ref(st('alice'), `rooms/${ROOM}/once/bob/general/once1.jpg`), jpeg, { contentType: 'image/jpeg' }));
    await assertSucceeds(uploadBytes(ref(st('alice'), path), jpeg, { contentType: 'image/jpeg' }));
    await assertFails(getBytes(ref(st('alice'), path)));   // the sender can't read it back
    await assertFails(getBytes(ref(st('eve'), path)));     // outsiders never
    await assertSucceeds(getBytes(ref(st('bob'), path)));  // the recipient, with a view left
    await msg({ viewCount: 1 });
    await assertFails(getBytes(ref(st('bob'), path)));     // used up
  });
});
