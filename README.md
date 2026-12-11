# triage-bot

The bot triages matroid/matroid issues labelled `TriageBot: To Triage`. For each one it brings up a worktree of matroid with its own frontend stack, asks a Claude agent to find the root cause, checks the agent's reproduction itself, and moves the issue to an outcome label with a comment. For a reproduced bug it then writes a fix plan, has a second agent implement it in the same worktree, checks that work itself and opens a draft pull request that fixes the issue. `CLAUDE.md` describes how it works.

| Label                                     | When                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `TriageBot: Verified`                     | the bot confirmed a unit test or a browser reproduction of the root cause |
| `TriageBot: can't repro`                  | a root cause that neither a unit test nor the browser reproduced          |
| `TriageBot: can not find issue in code`   | the code shows the reported behavior cannot happen                        |
| `TriageBot: Missing information on Issue` | the agent needs more from the reporter                                    |
| `TriageBot: Escalate`                     | a decision only a person can make                                         |
| `TriageBot: Rejected`                     | the fix needs files outside the frontend source                           |
| `TriageBot: Speccing`                     | the spec agent is writing a fix plan for a Verified issue                 |
| `TriageBot: To Implement`                 | reproduced, and the fix plan is posted on the issue                       |
| `TriageBot: Error`                        | the bot failed: worktree, sign-in, media, timeout or an unusable result   |

A Verified issue then goes to a second agent that specs out the fix. The issue carries `TriageBot: Speccing` while it runs. With a usable spec the bot posts it as a second comment and moves the issue to `TriageBot: To Implement`. The fix plan is inside `<GENERATED_PLAN>` tags (the commit, the repro test, the goal, then `### Changes`, `### Tests` and `### Playwright cases`) and the agent's decision log is inside `<DESIGN_NOTES>` tags. The plan block is written for an implementing agent to read later. The notes are for people. Without a usable spec, or when the spec step fails, the issue goes back to `TriageBot: Verified`.

## Requirements

- Node 26 and yarn 1. Run `yarn install`.
- The matroid main stack running from `~/matroid`, with Docker. The bot makes each issue's worktree from that checkout, so its traefik serves the worktree's route.
- `bubblewrap` and `socat` for the agent's sandbox. On Ubuntu 24.04 and later, also an AppArmor profile that lets `bwrap` create user namespaces.
- `ffmpeg` and `ffprobe` for videos and Looms on issues.

## Environment variables

| Variable                              | Needed for          | Notes                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_PAT`                          | the bot             | reads issues and attachments, writes labels and comments, pushes `triagebot/issue-<n>-<sha7>` branches and opens pull requests. Never passed to the agent.                                                            |
| `ANTHROPIC_API_KEY`                   | the agent           | or a Claude login on the machine                                                                                                                                                                                      |
| `PLAYWRIGHT_EMAIL`, `PLAYWRIGHT_PASS` | the agent's browser | a QA account on the local stack, without MFA. Read by the bot only and stripped from the agent's environment. They can also go in `~/.config/playwright-qa.env` (below). Without them the agent runs with no browser. |
| `MATROID_MAIN_REPO`                   | optional            | the matroid checkout whose stack is running, default `~/matroid`                                                                                                                                                      |
| `NO_WRITES`                           | optional            | `1` or `true` logs every GitHub write instead of making it                                                                                                                                                            |

## Playwright setup

The agent reproduces UI bugs with the Playwright MCP server against the issue's worktree stack. The bot signs in with the QA account, hands the server the session, and keeps the browser on that stack's origin. The server is pinned in `package.json` (`@playwright/mcp` 0.0.85 and its `playwright-core`) and runs from `node_modules/.bin`, so there is nothing to register with `claude mcp`.

1. Install the Chromium build that the pinned `playwright-core` expects:

   ```
   node node_modules/playwright-core/cli.js install chromium chromium-headless-shell
   ```

   Do this again after any upgrade of `@playwright/mcp`. Each version pins one Chromium build. If a run fails with `Executable doesn't exist at ...`, the build is missing.

2. Give the bot the QA account, either in its environment or in `~/.config/playwright-qa.env` with mode 600:

   ```
   PLAYWRIGHT_EMAIL=...
   PLAYWRIGHT_PASS=...
   ```

   Environment variables win over the file. The account must be able to sign in on the local stack, because the worktree stacks share its Mongo and Redis.

3. Check the stack serves a worktree. The bot names each one `wt-triage-<issue>.<DNS_NAME>.test`, with `DNS_NAME` from `~/matroid/local.env`. Nothing resolves that name: the bot points curl and Chromium at 127.0.0.1 itself, and traefik routes on the `wt-<slug>.` prefix. The `.test` suffix is there because `DNS_NAME` is an IP here, and Chromium rejects a host that ends in a number.

The stack is shared, so the agent is told to only look or create objects named `triagebot-<issue>`. The prompt is the only thing that enforces that. The browser's output (snapshots and console and network files) goes to `logs/<issue>/`, next to the issue's log.

## Running

- `yarn start` runs the bot. It writes labels and comments to matroid/matroid and pushes branches and opens pull requests there, so do not start it to check a change.
- `NO_WRITES=1 yarn start` runs it without writing to GitHub. It still runs the agent, which costs money, and still brings up a stack per issue.
- `yarn agent <worktree dir> <issue.json> [state] [stack url]` runs the agent on test data and never touches GitHub. Pass a stack URL (`https://wt-<slug>.<DNS_NAME>.test`) to give it a browser. The agent writes tests in the directory, so pass a worktree you can throw away.
- `yarn test`, `yarn typecheck` and `yarn lint` check a change.
