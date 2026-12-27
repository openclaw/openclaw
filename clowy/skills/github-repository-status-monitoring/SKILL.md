---
name: github-repository-status-monitoring
description: When monitoring a GitHub repository’s issues, PRs, and automation, compare verified item states over time and report access gaps without inventing changes.
---

# GitHub repository status monitoring

Produce a concise, evidence-based update on requested issues, pull requests, and automation runs without treating retrieval failures as state changes.

1. Identify the exact repository and requested item numbers, and establish the latest verified state for each from valid item-specific GitHub URLs or an authorized API/tool. Record status and update time where available.
2. For each later check, retrieve the same items with a live refresh and compare against the last verified state. Report only observed transitions as changes; distinguish open, closed, merged, and draft states when the source provides them.
3. If a listing or URL is rejected, do not infer that the item is missing, closed, or unchanged. Retry only through a supported source or valid item-specific URL; otherwise mark that item's current state unverified and identify the access limitation. Do not repeatedly query an unsupported page shape.
4. Check automation-run status only through a supported run/job endpoint or authorized tool. A PR update or issue timestamp is not proof of a running/completed workflow. Report run status as unverified when run data was not retrieved.
5. Before creating a test issue, dispatching automation, or changing repository state, inspect existing issues, PRs, and recent verified runs for a completed equivalent test; avoid duplicate side effects. Proceed only when the user authorized that test and the repository's stated safety criteria are satisfied.
6. Report the timestamp or revision of the evidence, what changed since the previous verified check, and any material verification gap. If nothing is verifiably new, say so without claiming access failures prove no change.
7. When a failed run's logs must be read from an egress-restricted host: log-download endpoints (results-receiver.actions.githubusercontent.com) can be blocked while api.github.com works, and check-run annotations may carry only the exit code. `$GITHUB_STEP_SUMMARY` content is not exposed through the check-runs API (`output.summary` stays null even when the summary step succeeded), so do not build a log-reading path on it. Instead, reproduce the exact failing command locally to isolate environment differences, and/or have the workflow persist the log where the allowed API can read it — for example, on failure, commit it via the Contents API using the workflow token (`contents: write`) to a dedicated branch that matches no workflow trigger, then fetch it through api.github.com. Prove the chosen log route once before depending on it for diagnosis.
