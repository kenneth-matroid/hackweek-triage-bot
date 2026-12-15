# Eval report 2026-12-15

triage-bot 44145f7. Browser: yes. Wall time 11 minutes.

Passed 0 of 1 runs.

| Issue | Passed | Runs |
|---|---|---|
| 20903 | 0 | 1 |

| End label | Runs |
|---|---|
| TriageBot: can't repro | 1 |

## Runs

- 20903 run 1 (try 1): TriageBot: can't repro, FAIL, 3 min. not graded. end triage [claude-haiku-5-5, 3855 input tokens, 23 output tokens] [claude-opus-5-5, 260989 input tokens, 4142 output tokens]

## Where each failed run broke

To fill in by hand from the logs in logs/eval: reproduction, spec or implementation.
- 20903 run 1: reproduction, at the bot's gate. The agent's test failed on the issue's `localeCompare` TypeError, but jest's 37 KB output passed the SDK's Bash cap and lost its `Tests: 1 failed` line, so `verifyRepro` read it as no failing test. With `--silent` the same run is 3.4 KB and keeps the line.
