import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { HookCallback, McpStdioServerConfig, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'winston';
import { LOG_DIR, step } from './log.ts';
import type { BrowserCall } from './types.ts';

// The Playwright tools the agent may call. Left out: evaluate and run_code_unsafe (code in the page) and the recording
// and tracing tools (the trace holds the session cookie). file_upload is in, limited by confineBrowser to media files in
// the worktree. The Implementer also gets VIDEO_TOOLS.
export const BROWSER_TOOLS = [
  'navigate',
  'navigate_back',
  'snapshot',
  'click',
  'type',
  'fill_form',
  'select_option',
  'press_key',
  'hover',
  'resize',
  'wait_for',
  'find',
  'take_screenshot',
  'console_messages',
  'network_requests',
  'network_request',
  'tabs',
  'close',
  'handle_dialog',
  'file_upload',
].map((t) => `mcp__playwright__browser_${t}`);

// The video tools, for the Implementer's video of its Playwright cases. A video holds only what the page shows.
export const VIDEO_TOOLS = ['start_video', 'video_chapter', 'stop_video'].map((t) => `mcp__playwright__browser_${t}`);

// The app loads resumable.js from cdnjs. Blocking it adds console errors the agent could take for the bug.
const CDN = 'https://cdnjs.cloudflare.com';

// The signed-in session login saves and the MCP server loads, in the per-issue temp dir.
const STATE = 'state.json';

// Nothing resolves the worktree host, so the browser maps it to this machine, where traefik serves it.
const resolverArg = (url: string) => `--host-resolver-rules=MAP ${new URL(url).hostname} 127.0.0.1`;

// The QA account from the environment or ~/.config/playwright-qa.env, as playwright-login.mjs reads it. Undefined
// when there is none. Only bot code reads it; the agent's environment drops PLAYWRIGHT_*.
export function qaAccount(): { email: string; pass: string } | undefined {
  // Variables already in the environment win over the file.
  try {
    process.loadEnvFile(join(homedir(), '.config/playwright-qa.env'));
  } catch {}
  const { PLAYWRIGHT_EMAIL: email, PLAYWRIGHT_PASS: pass } = process.env;
  return email && pass ? { email, pass } : undefined;
}

// Signs in to the stack at url and saves the session as a Playwright storage state in dir, as playwright-login.mjs
// does. The password never reaches the agent.
export async function login(url: string, dir: string, account: { email: string; pass: string }) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ args: [resolverArg(url)] });
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    // On a fresh stack /signin answers at once but webpack is still building the bundle, so the load event can take
    // minutes. Wait for the form instead.
    const res = await page.goto(`${url}/signin`, { waitUntil: 'commit' });
    if (!res?.ok()) throw new Error(`${url}/signin returned HTTP ${res?.status()}`);
    await page.waitForSelector('[data-selid=signin-email]', { timeout: 5 * 60_000 });
    await page.fill('[data-selid=signin-email]', account.email);
    await page.fill('[data-selid=signin-password]', account.pass);
    const reply = page.waitForResponse((r) => r.url().endsWith('/signin') && r.request().method() === 'POST');
    // If the click throws, this rejects when the browser closes, and unhandled it would take down the bot.
    reply.catch(() => {});
    await page.click('[data-selid=signin-submit]');
    // Only the status: the body could echo the account.
    const r = await reply;
    if (!r.ok()) throw new Error(`POST /signin returned HTTP ${r.status()}`);
    await page.waitForURL((u) => !u.pathname.startsWith('/signin'), { timeout: 15000 });
    await writeFile(join(dir, STATE), JSON.stringify(await page.context().storageState()), { mode: 0o600 });
  } finally {
    await browser.close();
  }
}

// The Playwright MCP server for the stack at url, pinned in package.json and run from node_modules, signed in with
// the session login saved in dir. Its config file goes in dir and its output in outDir, both outside the worktree.
export async function playwrightServer(url: string, dir: string, outDir: string): Promise<McpStdioServerConfig> {
  const config = join(dir, 'playwright-mcp.json');
  await writeFile(
    config,
    JSON.stringify({
      browser: { browserName: 'chromium', isolated: true, launchOptions: { headless: true, args: [resolverArg(url)] } },
    }),
  );
  return {
    type: 'stdio',
    command: join(import.meta.dirname, '..', 'node_modules', '.bin', 'playwright-mcp'),
    args: [
      '--config',
      config,
      '--ignore-https-errors',
      // Not a security boundary and blind to redirects, says its help; confineBrowser is the check.
      '--allowed-origins',
      `${new URL(url).origin};${CDN}`,
      '--storage-state',
      join(dir, STATE),
      // For VIDEO_TOOLS. It also enables tracing and other devtools tools, which confineBrowser denies.
      '--caps',
      'devtools',
      '--output-dir',
      outDir,
    ],
  };
}

// The Implementer's screenshots, which go in its PR, and the rest of the MCP output. Gitignored.
export const ARTIFACT_DIR = join(import.meta.dirname, '..', 'playwright_artifacts');

// Signs in to the stack at url and returns its origin, the Playwright MCP server signed in there and a close function
// that deletes the session file. Undefined when there is no QA account. The session file and the server config go in
// a temp dir outside the worktree, and the MCP output in <root>/<issue>: beside the issue log, or for the Implementer,
// ARTIFACT_DIR.
export async function openBrowser(url: string, issue: number, logger: Logger, root = LOG_DIR) {
  const account = qaAccount();
  if (!account) return void logger.warn('no QA account in PLAYWRIGHT_EMAIL and PLAYWRIGHT_PASS, so no browser');
  const origin = new URL(url).origin;
  const dir = await mkdtemp(join(tmpdir(), 'triage-browser-'));
  const close = () => rm(dir, { recursive: true, force: true });
  try {
    await step(logger, 'sign in to the stack', () => login(origin, dir, account));
    const outDir = join(root, String(issue));
    await mkdir(outDir, { recursive: true });
    return { origin, outDir, server: await playwrightServer(origin, dir, outDir), close };
  } catch (err) {
    await close();
    throw err;
  }
}

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' as const,
    permissionDecision: 'deny' as const,
    permissionDecisionReason: reason,
  },
});

// Keeps the browser on the worktree stack. The browser runs in the MCP server, outside the Bash sandbox, so this
// hook is what stops it opening another origin or a file:// URL. The origin must match exactly: a prefix would let
// wt-triage-1 reach wt-triage-12. Any filename argument is denied, so the server writes only into its output dir. An
// upload must be an image or video inside root, the worktree, after links are resolved, and outside node_modules and
// .git, so the agent can classify a fixture but not send the machine's other files to the stack.
export function confineBrowser(origin: string, root: string, tools = BROWSER_TOOLS): HookCallback {
  return async (hookInput) => {
    const { tool_name, tool_input } = hookInput as PreToolUseHookInput;
    if (!tool_name.startsWith('mcp__')) return {};
    if (!tools.includes(tool_name)) return deny(`${tool_name} is not allowed`);
    const input = (tool_input ?? {}) as { url?: unknown; filename?: unknown; paths?: unknown };
    if (tool_name.endsWith('browser_file_upload')) {
      const paths = Array.isArray(input.paths) ? input.paths : [];
      for (const p of paths) if (!(await isUploadable(root, p))) return deny(UPLOAD_RULE);
    }
    if (input.filename !== undefined) return deny('leave out filename; output is saved for you');
    if (input.url !== undefined) {
      let ok = false;
      try {
        ok = new URL(String(input.url)).origin === origin;
      } catch {}
      if (!ok) return deny(`only ${origin} may be opened`);
    }
    return {};
  };
}

const UPLOAD_RULE =
  'upload only image or video files from this worktree, outside node_modules and .git, such as ' +
  'matroid-node/test/test-files/dog.jpg';

async function isUploadable(root: string, path: unknown): Promise<boolean> {
  if (typeof path !== 'string' || !/\.(jpe?g|png|gif|webp|bmp|tiff?|mp4|mov|webm|avi|mkv)$/i.test(path)) return false;
  try {
    const rel = relative(await realpath(root), await realpath(resolve(root, path)));
    const parts = rel.split(/[\\/]/);
    return !rel.startsWith('..') && !isAbsolute(rel) && !parts.includes('node_modules') && !parts.includes('.git');
  } catch {
    return false;
  }
}

// Playwright's words, in a failed hover or click, for an element that sits on top of the target.
const INTERCEPTS = 'intercepts pointer events';

// Every string in a tool input, however deeply nested.
const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

// Decides from the agent's own browser calls whether it reproduced the bug: a page of the worktree origin loaded,
// and a later browser result that is not an error holds browser_evidence word for word. The agent's claim is not
// enough. ponytail: this proves the agent saw that text on this commit, not that the text is the bug.
// One kind of error result counts: a hover or click that failed because another element "intercepts pointer events".
// An element that blocks another shows up nowhere else, and the evidence must quote that phrase.
export function verifyBrowserRepro(
  calls: BrowserCall[],
  origin: string,
  evidence: string | undefined,
): { verified: boolean; reason: string } {
  // Whitespace is collapsed on both sides: snapshots are indented YAML and the model may rewrap what it copies.
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
  const text = flat(evidence ?? '');
  if (text.length < 8) return { verified: false, reason: 'no browser evidence of at least 8 characters' };
  // Text the agent typed would show up in later snapshots, and results repeat the URL it opened, so neither counts.
  // The input's string values are compared, not its JSON, which escapes quotes and line breaks and so would let typed
  // text with either through.
  if (calls.some((c) => strings(c.input).some((s) => flat(s).includes(text))))
    return { verified: false, reason: 'the browser evidence is text the agent sent to the browser' };
  const loaded = calls.findIndex((c) => {
    if (c.isError || !c.tool.endsWith('browser_navigate')) return false;
    try {
      return new URL(String(c.input.url)).origin === origin;
    } catch {
      return false;
    }
  });
  if (loaded < 0) return { verified: false, reason: `no page of ${origin} loaded` };
  const blocked = (c: BrowserCall) => /browser_(hover|click)$/.test(c.tool) && text.includes(INTERCEPTS);
  if (!calls.slice(loaded + 1).some((c) => (!c.isError || blocked(c)) && flat(c.output).includes(text)))
    return { verified: false, reason: 'the browser evidence is not in any browser result after the page loaded' };
  return { verified: true, reason: 'the browser showed the evidence on this commit' };
}
