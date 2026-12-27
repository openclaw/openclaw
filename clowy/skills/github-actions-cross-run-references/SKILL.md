---
name: github-actions-cross-run-references
description: When a workflow links another workflow's run (receipt, report, comment), resolve the real run id, not github.run_id, and verify it.
---

# Referencing another workflow's run from a GitHub Actions job

Produce reports, comments or receipts that point at the run which actually did the work, not at the run that writes the receipt.

## The trap

`${{ github.run_id }}` (and `github.run_url`) always identify the **currently executing** run. In a repo with a dispatch workflow plus a separate report workflow, both fire on the same event milliseconds apart, get the same `created_at`, the same head branch and often the same `display_title` — so a report that embeds `github.run_id` silently links to itself. This is invisible in the UI: both runs are green and the URL resolves.

## Resolve the intended run explicitly

1. Query the specific workflow's runs, not the repo's runs: `gh api "repos/$REPOSITORY/actions/workflows/<dispatch>.yml/runs?event=issues&per_page=50"`.
2. Correlate on content first, time second. For `issues` events, a run's `display_title` is the issue title; match it and use the smallest absolute difference between `.created_at` and `${{ github.run_started_at }}` as tiebreaker, with a bound (e.g. ≤600 s). Do the filtering with a real `jq` via a pipe — `gh api --jq` accepts only a filter string, so `--jq --arg title "$X" '...'` consumes `--arg` as the filter and fails with `accepts 1 arg(s), received 4`, leaving `$title` undefined. Query parameters are fine through `gh api --method GET ... -f event=issues -f per_page=100 -f "created=>=$since"`; guard the result with `if length > 0 then … else empty end` rather than `last | .id`, which errors on an empty array.
3. Verify before trusting: fetch both run ids and compare `name` and `path` (`/actions/runs/<id>`) — a candidate whose `path` differs from the workflow you meant is the wrong link even if the timing matches.
4. Fail closed. If no candidate matches the title/time bound, emit `::error::` and stop; never fall back to `github.run_id` or drop the link silently, because a wrong-but-plausible link is worse than a missing one.
5. Deterministic alternatives when guessing is unacceptable: create the report inside the dispatching workflow (`github.run_id` is correct there, and the issue number is in `github.event`), or have the dispatching workflow upload an artifact carrying the issue number and trigger the report with `workflow_run`.

Working shape (validated against live run data, returns the dispatch run rather than the report run):

```bash
RUN_URL="$GITHUB_SERVER_URL/$REPOSITORY/actions/runs/$(
  gh api "repos/$REPOSITORY/actions/workflows/$DISPATCH_WORKFLOW/runs?event=issues&per_page=50" \
  | jq -r --arg title "$ISSUE_TITLE" --arg self "$SELF_RUN_STARTED" '
      [.workflow_runs[] | select(.display_title == $title)
       | {id: .id, delta: (((.created_at|fromdate) - ($self|fromdate)) | fabs)}]
      | sort_by(.delta)
      | if (length > 0 and .[0].delta <= 600) then .[0].id else empty end')"
```

## Existing artifacts stay wrong

Editing the workflow does not repair receipts already committed, opened as PRs, or posted as comments. Search for the old run URL (`gh search code` or grep over `reports/`) and correct those files in a separate change; state which artifacts carry the old id.

## Copies across repositories

Dispatch/report workflow pairs are usually copied verbatim, so the same bug exists in every repo that carries the file. Resolve the target list before offering a fix (`/user/repos?per_page=100&affiliation=owner`, then fetch `.github/workflows/<file>` per repo and grep for `run_id`), and report the affected repositories by name so the fix is scoped to all of them rather than one. Treat forks and archived repos separately; do not widen the change beyond explicit authorization.
