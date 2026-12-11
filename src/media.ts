import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Logger } from 'winston';
import { message, step } from './log.ts';
import type { Image, Issue, Media } from './types.ts';

const run = promisify(execFile);
const opts = { maxBuffer: 64 * 1024 * 1024 };

const MAX_IMAGES = 60; // per issue
const MAX_FRAMES = 30; // per video
const MAX_BYTES = 200 * 1024 * 1024;
const ATTEMPTS = 2; // the first read and one retry, for a flaky download or a Loom playlist that expired mid-read
const TIMEOUT_MS = 60_000;

// GitHub attachments, in the current and the older form, and public Loom shares.
const GITHUB_ASSET =
  /https:\/\/github\.com\/(?:user-attachments\/assets|[\w.-]+\/[\w.-]+\/assets\/\d+)\/[0-9a-f-]{36}/g;
const LOOM = /https:\/\/(?:www\.)?loom\.com\/share\/[0-9a-f]{32}/g;
// Video links the bot cannot fetch. Logged so a missed attachment is visible.
const SKIPPED = /https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be|vimeo\.com|drive\.google\.com)\/[^\s)"'<>\]]+/g;

const uniq = (texts: string[], re: RegExp) => [...new Set(texts.flatMap((t) => [...t.matchAll(re)].map((m) => m[0])))];

// The attachment links in the issue body and comments, deduplicated, in the order they appear, and the video links
// the bot cannot fetch.
export function findMedia(texts: string[]): { media: string[]; skipped: string[] } {
  const all = new RegExp(`${GITHUB_ASSET.source}|${LOOM.source}`, 'g');
  return { media: uniq(texts, all), skipped: uniq(texts, SKIPPED) };
}

// Loom playlists name their segments by relative path, and ffmpeg drops the signed query string when it resolves
// them, which Loom answers with 403. This makes every segment an absolute URL that carries the query string.
export function signPlaylist(text: string, baseUrl: string, query: string) {
  return text
    .split('\n')
    .map((line) => (line.trim() && !line.startsWith('#') ? `${new URL(line.trim(), baseUrl).href}?${query}` : line))
    .join('\n');
}

// Signed URLs end up in fetch and ffmpeg errors. Their query string is the credential, so it never reaches a log or the prompt.
const unsign = (text: string) => text.replace(/\?[^\s'"]*/g, '?…');

async function fetchOk(url: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

const ffmpegEnv = () => {
  const { GITHUB_PAT, GITHUB_TOKEN, ...env } = process.env;
  return env;
};
const ffmpeg = (...args: string[]) => run('ffmpeg', ['-v', 'error', '-y', ...args], { ...opts, env: ffmpegEnv() });

async function readImages(dir: string): Promise<Image[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
  return Promise.all(
    files.map(async (f) => ({
      mediaType: 'image/jpeg' as const,
      data: (await readFile(join(dir, f))).toString('base64'),
    })),
  );
}

// Turns a video into at most max JPEG frames, one a second at most, evenly spaced.
// ponytail: uniform sampling can miss a change shorter than the gap. Sample a window densely if verdicts need it.
async function frames(file: string, dir: string, max: number, kind: string) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {
    ...opts,
    env: ffmpegEnv(),
  });
  const duration = Number(stdout.trim());
  if (!(duration > 0)) throw new Error('could not read the video length');
  const n = Math.max(1, Math.min(max, Math.ceil(duration)));
  await mkdir(dir);
  await ffmpeg(
    '-i',
    file,
    '-vf',
    `fps=${n / duration},scale='min(1280,iw)':-2`,
    '-frames:v',
    String(n),
    '-q:v',
    '3',
    join(dir, 'frame_%03d.jpg'),
  );
  const images = await readImages(dir);
  return {
    caption: `${kind}, ${images.length} frames in order, one every ${(duration / images.length).toFixed(1)} s`,
    images,
  };
}

// github.com answers an attachment link in a private repository with 404 for most tokens (fine-grained PATs, and
// probably app tokens), and only the gh CLI's OAuth token gets through. The REST API's rendered HTML of the issue and
// its comments has every attachment as a signed private-user-images URL that needs no token, with the attachment's
// UUID in its path. The signature expires after a few minutes, so this runs again for every attempt.
// ponytail: one or two API calls per attachment, at most about 120 an issue. Cache the URLs for a minute if that matters.
async function signedUrls(issueUrl: string, token: string): Promise<string[]> {
  const api = issueUrl.replace(/^https:\/\/github\.com\//, 'https://api.github.com/repos/');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.full+json' };
  const html: string[] = [(await (await fetchOk(api, { headers })).json()).body_html ?? ''];
  for (let next: string | undefined = `${api}/comments?per_page=100`; next; ) {
    const res = await fetchOk(next, { headers });
    html.push(...(await res.json()).map((c: { body_html?: string }) => c.body_html ?? ''));
    next = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }
  return [...html.join('\n').matchAll(/https:\/\/private-user-images\.githubusercontent\.com\/[^"'\s<>]+/g)].map((m) =>
    m[0].replaceAll('&amp;', '&'),
  );
}

async function githubAttachment(url: string, issueUrl: string, token: string, dir: string, max: number) {
  const signed = await signedUrls(issueUrl, token).catch((err) => {
    throw new Error(`could not read the issue from the API: ${message(err)}`);
  });
  const uuid = url.slice(-36);
  const link = signed.find((u) => u.split('?')[0].includes(uuid));
  if (!link) throw new Error('no signed link for it in the issue HTML from the API');
  // No token: the signature in the query string is the credential.
  const res = await fetchOk(link);
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('over 200 MB');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error('over 200 MB');
  const type = res.headers.get('content-type') ?? '';
  const file = join(dir, 'source');
  await writeFile(file, bytes);
  if (type.startsWith('video/')) return frames(file, join(dir, 'frames'), max, 'video');
  if (!type.startsWith('image/')) throw new Error(`not an image or a video (${type || 'no content type'})`);
  // One path for every image type: a JPEG no larger than 1568 px on its long edge, the first frame of a GIF.
  await ffmpeg(
    '-i',
    file,
    '-frames:v',
    '1',
    '-vf',
    "scale='min(1568,iw)':'min(1568,ih)':force_original_aspect_ratio=decrease",
    '-q:v',
    '3',
    join(dir, 'image.jpg'),
  );
  return { caption: 'image', images: await readImages(dir) };
}

// A public Loom share page embeds a signed HLS playlist. A private Loom has none.
async function loomVideo(url: string, dir: string, max: number) {
  const html = await (await fetchOk(url)).text();
  const master = html
    .match(/https:\/\/luna\.loom\.com\/[^"]*?\/hls\/playlist\.m3u8[^"]*/)?.[0]
    ?.replaceAll('&amp;', '&');
  if (!master) throw new Error('no video in the share page, the Loom may be private');
  const query = master.split('?')[1] ?? '';
  // The rendition with the highest bandwidth.
  const lines = (await (await fetchOk(master)).text()).split('\n');
  const renditions = lines.flatMap((l, i) =>
    l.startsWith('#EXT-X-STREAM-INF')
      ? [{ bw: Number(l.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0), path: lines[i + 1]?.trim() }]
      : [],
  );
  const best = renditions.filter((r) => r.path).sort((a, b) => b.bw - a.bw)[0];
  if (!best) throw new Error('no video rendition in the Loom playlist');
  const rendition = new URL(best.path, master.split('?')[0]).href;
  const playlist = join(dir, 'loom.m3u8');
  await writeFile(playlist, signPlaylist(await (await fetchOk(`${rendition}?${query}`)).text(), rendition, query));
  await ffmpeg('-protocol_whitelist', 'file,https,tls,tcp', '-i', playlist, '-c', 'copy', join(dir, 'loom.mp4'));
  return frames(join(dir, 'loom.mp4'), join(dir, 'frames'), max, 'Loom video');
}

// How mediaErrorComment starts. That comment lists each failed link, so collectMedia skips it: read as media, the
// link would fail every later triage, also once the reporter has replaced the attachment.
export const MEDIA_ERROR_START = 'TriageBot could not read some of the media on this issue';

// Thrown when any attachment in the issue could not be read. handleIssue posts the failures and the media the bot
// supports, and the issue goes to Error without the agent running.
export class MediaError extends Error {
  failures: { url: string; reason: string }[];
  constructor(failures: { url: string; reason: string }[]) {
    super(
      `could not read ${failures.length} attachment(s): ${failures.map((f) => `${f.url} (${f.reason})`).join(', ')}`,
    );
    this.failures = failures;
  }
}

// Downloads every attachment in the issue and turns each into images: an image as is, a video or a Loom as frames.
// Works in a temp directory outside the worktree, which it deletes. Attachments past the image cap, in order of
// appearance, get a note and are not fetched. Video links the bot cannot fetch (YouTube and the like) are only logged.
// Each attachment is read up to ATTEMPTS times, retryDelayMs apart. If any attachment still fails, or anything else
// goes wrong, it throws a MediaError once it has tried them all.
export async function collectMedia(issue: Issue, token: string, logger: Logger, retryDelayMs = 2000): Promise<Media> {
  const media: Media = new Map();
  const comments = issue.comments.map((c) => c.body).filter((b) => !b.startsWith(MEDIA_ERROR_START));
  const { media: urls, skipped } = findMedia([issue.body, ...comments]);
  for (const url of skipped) logger.info('media: skipped a video link the bot cannot fetch', { url });
  if (!urls.length) return media;
  const failures: { url: string; reason: string }[] = [];
  let root = '';
  try {
    await mkdir(join(tmpdir(), 'triage-bot', 'media'), { recursive: true });
    root = await mkdtemp(join(tmpdir(), 'triage-bot', 'media', `${issue.number}-`));
    let left = MAX_IMAGES;
    for (const [i, url] of urls.entries()) {
      if (left <= 0) {
        media.set(url, { note: `not attached: over the ${MAX_IMAGES} image cap` });
        continue;
      }
      const max = Math.min(MAX_FRAMES, left);
      for (let attempt = 1; ; attempt++) {
        // A fresh directory per attempt, so a half-written file from a failed one is never read.
        const dir = join(root, `${i}-${attempt}`);
        await mkdir(dir);
        try {
          // Unsigned inside the step, because step logs the error it gets before rethrowing it.
          const item = await step(logger, `media ${url} (attempt ${attempt} of ${ATTEMPTS})`, () =>
            (url.includes('loom.com')
              ? loomVideo(url, dir, max)
              : githubAttachment(url, issue.url, token, dir, max)
            ).catch((err) => {
              throw new Error(unsign(message(err)));
            }),
          );
          media.set(url, item);
          left -= item.images.length;
          logger.info('media: attached', { url, caption: item.caption, images: item.images.length, attempt });
          break;
        } catch (err) {
          const reason = unsign(message(err)).slice(0, 300);
          if (attempt < ATTEMPTS) {
            logger.info('media: retrying', { url, reason, attempt });
            await sleep(retryDelayMs);
            continue;
          }
          failures.push({ url, reason });
          logger.info('media: not loaded', { url, reason, attempts: attempt });
          break;
        }
      }
    }
  } catch (err) {
    failures.push({ url: 'all attachments', reason: unsign(message(err)).slice(0, 300) });
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
  if (failures.length) throw new MediaError(failures);
  return media;
}

export type Block =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: Image['mediaType']; data: string } };

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Splits one text (the issue body or one comment) at each attachment link and puts the attachment's images in its
// place, after a numbered marker, so the agent sees each image where the reporter put it. The link is the whole
// <img> tag, the whole Markdown image or the bare URL. numbers is shared across the body and comments: attachments
// are numbered in order of first appearance, and a link seen before gets a marker and no second copy of its images.
export function interleave(text: string, media: Media, numbers: Map<string, number>): Block[] {
  if (!media.size) return [{ type: 'text', text }];
  const keys = [...media.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  const link = new RegExp(`<img\\b[^>]*?(${keys})[^>]*>|!\\[[^\\]]*\\]\\((${keys})\\)|(${keys})`, 'g');
  const blocks: Block[] = [];
  let at = 0;
  for (const m of text.matchAll(link)) {
    const url = m[1] ?? m[2] ?? m[3];
    blocks.push({ type: 'text', text: text.slice(at, m.index) });
    at = m.index + m[0].length;
    const again = numbers.has(url);
    if (!again) numbers.set(url, numbers.size + 1);
    const n = numbers.get(url);
    const item = media.get(url)!;
    if (again) blocks.push({ type: 'text', text: `[attachment ${n} again: ${url}, shown above]` });
    else if ('note' in item) blocks.push({ type: 'text', text: `[attachment ${n}: ${url}, ${item.note}]` });
    else {
      blocks.push({ type: 'text', text: `[attachment ${n}: ${url}, ${item.caption}]` });
      for (const img of item.images)
        blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
    }
  }
  blocks.push({ type: 'text', text: text.slice(at) });
  return blocks;
}

// Joins neighbouring text blocks and drops empty ones, so a prompt with no images is one text block.
export function mergeText(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out.at(-1);
    if (b.type === 'text' && last?.type === 'text') last.text += b.text;
    else out.push(b.type === 'text' ? { ...b } : b);
  }
  return out.filter((b) => b.type !== 'text' || b.text);
}
