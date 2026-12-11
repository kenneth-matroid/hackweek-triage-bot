import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BROWSER_TOOLS, confineBrowser, verifyBrowserRepro } from './browser.ts';
import type { BrowserCall } from './types.ts';

const origin = 'https://wt-triage-1.10.0.0.1.test';
const call = (tool: string, input: object, output = '', isError = false): BrowserCall => ({
  tool: `mcp__playwright__browser_${tool}`,
  input: input as Record<string, unknown>,
  output,
  isError,
});

test('verifyBrowserRepro needs the evidence in a browser result after a page of the origin loaded', () => {
  const evidence = 'TypeError: x is undefined';
  const nav = call('navigate', { url: `${origin}/detectors` }, 'Page URL: ...');
  const seen = call('console_messages', { level: 'error' }, `[ERROR] ${evidence} at a.js:3`);
  assert.equal(verifyBrowserRepro([nav, seen], origin, evidence).verified, true);
  assert.equal(verifyBrowserRepro([nav, seen], origin, undefined).verified, false);
  assert.equal(verifyBrowserRepro([nav, seen], origin, 'Type').verified, false); // too short to mean anything
  assert.equal(verifyBrowserRepro([seen, nav], origin, evidence).verified, false); // before the page loaded
  assert.equal(verifyBrowserRepro([{ ...nav, isError: true }, seen], origin, evidence).verified, false);
  assert.equal(verifyBrowserRepro([nav, { ...seen, isError: true }], origin, evidence).verified, false);
  const other = call('navigate', { url: 'https://wt-triage-12.10.0.0.1.test/' });
  assert.equal(verifyBrowserRepro([other, seen], origin, evidence).verified, false);
  // Indented YAML and a rewrapped copy still match.
  const yaml = call('snapshot', {}, '- alert:\n    TypeError: x is\n    undefined');
  assert.equal(verifyBrowserRepro([nav, yaml], origin, 'TypeError: x is\nundefined').verified, true);
  const typed = call('type', { ref: 'e1', text: evidence });
  assert.equal(verifyBrowserRepro([nav, typed, call('snapshot', {}, evidence)], origin, evidence).verified, false);
  // Typed text with quotes or a line break, which JSON would escape, and text nested in a form's fields.
  for (const text of ['triagebot-1 says "hello" there', 'line one\nline two here']) {
    const calls = [nav, call('type', { ref: 'e1', text }), call('snapshot', {}, `- textbox: ${text}`)];
    assert.equal(verifyBrowserRepro(calls, origin, text).verified, false);
  }
  const form = call('fill_form', { fields: [{ name: 'Name', value: 'triagebot-1 detector' }] });
  const shown = call('snapshot', {}, '- textbox: triagebot-1 detector');
  assert.equal(verifyBrowserRepro([nav, form, shown], origin, 'triagebot-1 detector').verified, false);
});

test('verifyBrowserRepro counts a hover or click that another element blocked', () => {
  const evidence =
    '<div class="account-tooltip">You can…</div> from <div class="info-bar">…</div> subtree intercepts pointer events';
  const nav = call('navigate', { url: `${origin}/account` }, 'Page URL: ...');
  const output = `Error: locator.hover: Timeout 5000ms exceeded.\n  - ${evidence}\n  - retrying hover action`;
  const hover = call('hover', { target: '#endpoint-form input' }, output, true);
  assert.equal(verifyBrowserRepro([nav, hover], origin, evidence).verified, true);
  assert.equal(
    verifyBrowserRepro([nav, { ...hover, tool: hover.tool.replace('hover', 'click') }], origin, evidence).verified,
    true,
  );
  // Any other part of the error, or the same error from another tool, is still not evidence.
  assert.equal(verifyBrowserRepro([nav, hover], origin, 'Timeout 5000ms exceeded').verified, false);
  assert.equal(
    verifyBrowserRepro([nav, { ...hover, tool: 'mcp__playwright__browser_evaluate' }], origin, evidence).verified,
    false,
  );
  assert.equal(verifyBrowserRepro([hover, nav], origin, evidence).verified, false);
});

test('confineBrowser keeps the browser on the worktree origin', async () => {
  const hook = confineBrowser(origin);
  const decide = async (tool: string, input: object) => {
    const out = (await hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never, undefined, {
      signal: new AbortController().signal,
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    return out.hookSpecificOutput?.permissionDecision ?? 'allow';
  };
  const nav = 'mcp__playwright__browser_navigate';
  assert.equal(await decide(nav, { url: `${origin}/detectors?x=1` }), 'allow');
  assert.equal(await decide(nav, { url: 'https://wt-triage-12.10.0.0.1.test/' }), 'deny');
  assert.equal(await decide(nav, { url: `${origin}.evil.com/` }), 'deny');
  assert.equal(await decide(nav, { url: 'file:///etc/passwd' }), 'deny');
  assert.equal(await decide(nav, { url: 'not a url' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_tabs', { action: 'new', url: 'https://example.com' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_take_screenshot', { filename: '/home/x/a.png' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_take_screenshot', {}), 'allow');
  assert.equal(await decide('mcp__playwright__browser_evaluate', { function: '() => 1' }), 'deny');
  assert.equal(await decide('mcp__other__thing', {}), 'deny');
  assert.equal(await decide('Read', { file_path: '/etc/passwd' }), 'allow'); // confineTo's job
  assert.ok(!BROWSER_TOOLS.some((t) => /evaluate|run_code|file_upload|tracing|video/.test(t)));
});
