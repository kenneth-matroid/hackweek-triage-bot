# Eval report 2026-12-15

triage-bot 800d071. Browser: yes. Wall time 10 minutes.

Passed 0 of 1 runs.

| Issue | Passed | Runs |
|---|---|---|
| 20903 | 0 | 1 |

| End label | Runs |
|---|---|
| TriageBot: PR Opened | 1 |

## Runs

- 20903 run 1 (try 1): TriageBot: PR Opened, FAIL, 5 min. kept tests failed: matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/__tests__/DetectionGridMonitoringMenu.test.tsx: <DetectionGridMonitoringMenu /> label naming falls back to the detector outputs for a detected index the monitoring never stored; matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/__tests__/DetectionGridMonitoringMenu.test.tsx: <DetectionGridMonitoringMenu /> label naming names labels by class index, not by position in labelNamesToDetect. 1 git commands denied. end triage [claude-haiku-5-5, 3855 input tokens, 23 output tokens] [claude-opus-5-5, 260989 input tokens, 4142 output tokens] end triage [claude-haiku-5-5, 3858 input tokens, 23 output tokens] [claude-opus-5-5, 325971 input tokens, 6019 output tokens] end spec [claude-haiku-5-5, 3858 input tokens, 23 output tokens] [claude-opus-5-5, 405140 input tokens, 8058 output tokens] end implement [claude-haiku-5-5, 4304 input tokens, 30 output tokens] [claude-opus-5-5, 158616 input tokens, 4069 output tokens]

## Where each failed run broke

To fill in by hand from the logs in logs/eval: reproduction, spec or implementation.
- 20903 run 1: spec. Reproduction was verified this time (`--silent`). The spec and fix only stop the crash: unnamed indices show as `Label <n>` and names still come by position, so the two historical tests on label naming fail (expected `dog`, got `unknown object`; expected `ant` from the detector outputs, got `Label 2`). The crash test passes and there are no regressions. The issue title only names the crash, so the agent fixed what it was shown. Note: this run's log folder also holds the first run's log, so the usage line counts the first run's triage too.
