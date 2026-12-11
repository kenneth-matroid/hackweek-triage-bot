import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectMedia,
  findMedia,
  interleave,
  MEDIA_ERROR_START,
  MediaError,
  mergeText,
  signPlaylist,
} from './media.ts';
import { quiet } from './testing.ts';
import type { Media } from './types.ts';

const IMG = 'https://github.com/user-attachments/assets/5e24a65d-f935-421c-a689-70d279256dd3';
const VID = 'https://github.com/user-attachments/assets/77e45a8b-f428-41e5-a67a-d0ea3fc3df7c';
const OLD = 'https://github.com/matroid/matroid/assets/1234/0a1b2c3d-0000-4000-8000-000000000000';
const LOOM_URL = 'https://www.loom.com/share/017808a484e04f65ac34924c86bfb9bb';

test('findMedia lists attachments once, in order, and the video links it cannot fetch', () => {
  const body = `<img width="304" alt="image" src="${IMG}" />\nsee ${VID}\n![shot](${OLD})\nhttps://github.com/matroid/matroid/pull/21513`;
  const comment = `again ${IMG} and ${LOOM_URL}?sid=1, also https://youtu.be/abc and https://drive.google.com/file/d/x/view`;
  assert.deepEqual(findMedia([body, comment]), {
    media: [IMG, VID, OLD, LOOM_URL],
    skipped: ['https://youtu.be/abc', 'https://drive.google.com/file/d/x/view'],
  });
});

test('signPlaylist makes every segment an absolute URL with the signed query string', () => {
  const playlist = '#EXTM3U\n#EXTINF:4,\nvideo-0.ts\n#EXTINF:4,\nsub/video-1.ts\n';
  assert.equal(
    signPlaylist(playlist, 'https://luna.loom.com/id/x/hls/mediaplaylist.m3u8', 'Policy=p&Signature=s'),
    '#EXTM3U\n#EXTINF:4,\nhttps://luna.loom.com/id/x/hls/video-0.ts?Policy=p&Signature=s\n#EXTINF:4,\nhttps://luna.loom.com/id/x/hls/sub/video-1.ts?Policy=p&Signature=s\n',
  );
});

test('interleave puts each attachment where its link was, numbered across body and comments', () => {
  const img = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
  const media: Media = new Map<
    string,
    { caption: string; images: { mediaType: 'image/jpeg'; data: string }[] } | { note: string }
  >([
    [IMG, { caption: 'image', images: [{ mediaType: 'image/jpeg', data: 'A' }] }],
    [
      VID,
      {
        caption: 'video, 2 frames in order, one every 1.0 s',
        images: [
          { mediaType: 'image/jpeg', data: 'V1' },
          { mediaType: 'image/jpeg', data: 'V2' },
        ],
      },
    ],
    [LOOM_URL, { note: 'not loaded: no video in the share page, the Loom may be private' }],
  ]);
  const numbers = new Map<string, number>();
  const body = interleave(`before <img alt="x" src="${IMG}" /> middle ![v](${VID}) after`, media, numbers);
  assert.deepEqual(mergeText(body), [
    { type: 'text', text: `before [attachment 1: ${IMG}, image]` },
    img('A'),
    { type: 'text', text: ` middle [attachment 2: ${VID}, video, 2 frames in order, one every 1.0 s]` },
    img('V1'),
    img('V2'),
    { type: 'text', text: ' after' },
  ]);
  assert.deepEqual(mergeText(interleave(`same ${IMG}, then ${LOOM_URL}`, media, numbers)), [
    {
      type: 'text',
      text: `same [attachment 1 again: ${IMG}, shown above], then [attachment 3: ${LOOM_URL}, not loaded: no video in the share page, the Loom may be private]`,
    },
  ]);
  assert.deepEqual(mergeText(interleave('no links here', media, numbers)), [{ type: 'text', text: 'no links here' }]);
  assert.deepEqual(
    mergeText([{ type: 'text', text: 'a' }, ...interleave('', new Map(), new Map()), { type: 'text', text: 'b' }]),
    [{ type: 'text', text: 'ab' }],
  );
});

const ISSUE_URL = 'https://github.com/o/r/issues/1';
const API_URL = 'https://api.github.com/repos/o/r/issues/1';
const SIGNED =
  'https://private-user-images.githubusercontent.com/1/2-5e24a65d-f935-421c-a689-70d279256dd3.png?jwt=a&b=c';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

// Fakes fetch for collectMedia: the issue and its comments from the API, with bodyHtml as the issue's rendered body,
// and signed answers every other URL. Records each URL and its Authorization header.
function fakeGitHub(bodyHtml: string, signed: () => Response) {
  const calls: { url: string; auth?: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    if (url === API_URL) return Response.json({ body_html: bodyHtml });
    if (url === `${API_URL}/comments?per_page=100`) return Response.json([]);
    return signed();
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = realFetch) };
}

test('collectMedia retries each attachment once, then throws a MediaError naming every one it could not read', async () => {
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url));
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const issue = {
      number: 1,
      title: 't',
      url: ISSUE_URL,
      body: `${IMG} and https://youtu.be/abc`,
      comments: [{ body: LOOM_URL }],
    };
    const err = await collectMedia(issue, 'token', quiet(), 0).catch((e) => e);
    assert.ok(err instanceof MediaError);
    assert.deepEqual(err.failures, [
      { url: IMG, reason: 'could not read the issue from the API: HTTP 404' },
      { url: LOOM_URL, reason: 'HTTP 404' },
    ]);
    assert.deepEqual(fetched, [API_URL, API_URL, LOOM_URL, LOOM_URL]); // the YouTube link is only logged
    assert.equal((await collectMedia({ ...issue, body: 'no media', comments: [] }, 'token', quiet(), 0)).size, 0);
    // The bot's own media error comment lists the link that failed. It is not read as media again.
    fetched.length = 0;
    const retried = {
      ...issue,
      body: 'replaced',
      comments: [{ body: `${MEDIA_ERROR_START}.\n\n- ${IMG}: over 200 MB` }],
    };
    assert.equal((await collectMedia(retried, 'token', quiet(), 0)).size, 0);
    assert.deepEqual(fetched, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('collectMedia reads an attachment from the signed link in the API HTML, again on the retry, without the token', async () => {
  let downloads = 0;
  const gh = fakeGitHub(`<p><img src="${SIGNED.replace('&', '&amp;')}" alt="x"></p>`, () =>
    ++downloads === 1
      ? new Response(null, { status: 502 })
      : new Response(PNG, { headers: { 'content-type': 'image/png' } }),
  );
  try {
    const issue = { number: 1, title: 't', url: ISSUE_URL, body: IMG, comments: [] };
    const media = await collectMedia(issue, 'token', quiet(), 0);
    const item = media.get(IMG);
    assert.ok(item && 'images' in item && item.images.length === 1 && item.images[0].mediaType === 'image/jpeg');
    // The issue HTML is read again before the retry, since the signature expires, and only the API gets the token.
    const comments = `${API_URL}/comments?per_page=100`;
    assert.deepEqual(gh.calls, [
      { url: API_URL, auth: 'Bearer token' },
      { url: comments, auth: 'Bearer token' },
      { url: SIGNED, auth: undefined },
      { url: API_URL, auth: 'Bearer token' },
      { url: comments, auth: 'Bearer token' },
      { url: SIGNED, auth: undefined },
    ]);
  } finally {
    gh.restore();
  }
});

test('collectMedia fails an attachment the API HTML has no signed link for, and never asks github.com', async () => {
  const gh = fakeGitHub('<p>no images</p>', () => new Response(null, { status: 500 }));
  try {
    const issue = { number: 1, title: 't', url: ISSUE_URL, body: IMG, comments: [] };
    const err = await collectMedia(issue, 'token', quiet(), 0).catch((e) => e);
    assert.ok(err instanceof MediaError);
    assert.deepEqual(err.failures, [{ url: IMG, reason: 'no signed link for it in the issue HTML from the API' }]);
    assert.ok(gh.calls.every((c) => c.url.startsWith(API_URL)));
  } finally {
    gh.restore();
  }
});
