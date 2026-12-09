# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- `yarn install` installs dependencies (yarn 1, `yarn.lock`). `yarn start` runs the bot. It triages matroid/matroid only and needs `GITHUB_TOKEN`, plus Anthropic credentials for the agent (`ANTHROPIC_API_KEY` or a Claude login).
- `yarn test` runs the tests with `node --test`. Run one with `node --test --test-name-pattern="root cause"`. `yarn typecheck` runs `tsc`.

Running the bot writes labels and comments to matroid/matroid. Do not start it to check a change. Use the tests.

## Architecture

The bot is TypeScript that Node 26 runs directly by stripping types, with no build step. The source is in `src/`. `index.ts` is the entry point and only runs the poll loop. `github.ts` holds the labels, the GitHub types, `updateClone`, `handleIssue` and `pollOnce`. `agent.ts` holds `askAgent` and its `confineTo` hook. `types.ts` holds the shared types. Use only erasable syntax (no enums, namespaces or parameter properties).

The loop polls matroid/matroid every five minutes for open issues labelled `TriageBot: To Triage`. Each poll first fetches the persistent shallow clone under `$TMPDIR/triage-bot/matroid/matroid` and resets it to the remote default branch. Issues are handled one at a time. The labels are the queue and the state, and an issue carries one TriageBot label at a time. `handleIssue` removes To Triage first, as the claim, so an issue is handled at most once even if a later write fails, then adds `TriageBot: Triaging` and calls `askAgent` with the issue and its comments. `askAgent` runs a Claude Agent SDK `query` with a 10 minute timeout that returns `escalate`, `missing_info` or `root_cause`. The outcome is `TriageBot: Escalate`, `TriageBot: Missing information on Issue` (with a comment listing what is missing and asking for a relabel to To Triage), or `TriageBot: Verified` (with a `Root Cause Step: <root cause>` comment naming the commit). Verified is terminal. A thrown error, a timeout or an unusable verdict goes to `TriageBot: Error`. An issue a crash leaves in Triaging stays there until someone relabels it.

Issue text is trusted (private repository), but the agent is still read-only and kept inside the clone. It only gets `Read`, `Grep` and `Glob`, loads no settings from this machine, and runs without `GITHUB_TOKEN` in its environment. `allowedTools` approves those tools for every path on the machine, so the `blockReadsOutsideWorkingDirectories` setting and the `confineTo` hook are what keep them inside the clone. Do not remove them. The SDK sandbox is also on, but it only covers shell commands, which the agent does not have, and it needs `bubblewrap` and `socat` on Linux, plus an AppArmor profile that lets `bwrap` create user namespaces on Ubuntu 24.04 and later, or every run fails. The clone passes the token through git's environment so it is never in `.git/config` or in a logged command line. Only the bot code calls GitHub, never the agent.

`pollOnce` and `handleIssue` take octokit, the triage function and the clone update function as arguments so `index.test.ts` can drive them with fakes. The clone and the agent call have no automated test.
