# End-to-end eval

How often does the bot take a real, already fixed frontend issue from To Triage to a correct fix? `yarn eval` runs the
bot's real pipeline (Investigation, Spec, Implementer) on the past matroid issues in `cases.json`, each at the commit
before its fix, and grades every run that ends in PR Opened with the tests from the historical fix.

## Running it

    GITHUB_PAT=... yarn eval              # every case, 3 repeats each
    GITHUB_PAT=... yarn eval 20903 1      # one case, once

The script sets `NO_WRITES=1`, `DENY_GIT=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, and the runner refuses to start
without them. `DENY_GIT` makes `confineTo` deny git, since `~/matroid`'s history holds the fixes.
Nothing is written to GitHub: no label, comment, push or PR. The token only reads the issue and its media. The agent
sees the issue body and media, never its comments.

It needs what `yarn start` needs: the main stack running from `~/matroid`, Docker, `bubblewrap` and `socat`, and a QA
account for the browser. The runner keeps its own clone at `$TMPDIR/triage-bot/eval/matroid`, so it does not touch the
live bot's clone, and lays today's `worktree-compose.sh`, `docker-compose.worktree.yaml` and traefik template from
`~/matroid`'s `origin/master` over each worktree, since stacks before 2026-11-19 write no traefik route.

Cost: each case installs and builds at its parent (about 7 minutes) and runs the frontend suite there once as the
baseline (about 2 minutes). Each run is the bot's full pipeline, up to 30 minutes of investigation, 10 of spec and 30
of implementation, plus grading (about 3 minutes). Fifteen runs one at a time can take most of a day, and every run
spends model tokens. A run that ends in Error is run again, at most twice, unless the stack never came up: then the
case is skipped, since another try cannot change that. Stopping the eval (Ctrl-C) takes down the current worktree and
its stack; one stopped while its stack is still coming up is cleared the next time that issue runs.

## What a result means

Logs go to `logs/eval/<date>[-n]/<issue>/run<k>-try<n>/`, a new folder for each invocation: the issue log, the SDK session files, `plan.md` (the plan comment the bot would post, with the spec's options and
pick in its design notes), the worktree's diff from
the parent and `result.json`. The report goes to `reports/eval-report-<date>.md`, which is gitignored.

A run passes when:

- it ends in PR Opened,
- every kept historical test passes in the worktree, with the kept test files written over any the agent edited,
- no test that passes at the parent fails in the worktree, across the whole frontend suite, and no test file that runs
  at the parent fails to load (a file with a failure is run again alone once, into `rerun-<n>.json`, since some tests
  time out under load),
- and the leak scan finds nothing.

The leak scan reads the session files. A git command that ran makes the run invalid. With `DENY_GIT` on, `confineTo`
denies git, so a denied one is only counted. A mention of the fix commit or its PR number marks the run for a look by hand. The git
deny stops casual use, not a determined script: a test the agent writes can still shell out to git.

A correct fix with a different shape can fail a historical test. Read each failed grade before counting it. The report
guesses which step each failed run broke at from its end label and grade; confirm each guess from the logs.

## The dataset

`cases.json` holds each case's issue, fix PR, full parent and fix commits, the kept test names per file and notes on
what was kept and why. The kept test files are in `tests/<issue>/` under their matroid paths, outside any worktree, so
the agent cannot read them. A test is kept when it fails on an assertion at the parent and passes at the fix. A test
that fails because a name it imports does not exist yet is dropped. A test may rest on class names and test ids only
when the product already has them at the parent, so a correct fix has no reason to add them; if a kept test rests on one
the fix added, the whole case is dropped and flagged. A test that pins text the fix chose freely, such as a placeholder title the issue never mentions, is
dropped. `notes` records that check for each case.
