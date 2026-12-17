# Release retrospective

Every beta, stable, and extended-stable release ends with a retrospective in
`openclaw/tideclaw`, including patch, fast-track, and beta-only releases. It is
a closeout step, not optional polish: the release is not done until the
retrospective PR is open and its ledger update passes.
Write it after core publication, platform assets, and main closeout are terminal,
or when execution hands off to another operator (a frozen Part 1 snapshot).
ClawHub never delays this PR: record pending or failed ClawHub work with its
owner, exact run/attempt, evidence, and next action; append its outcome later.

## Collect while releasing

Keep a notes file in the session scratch directory from the first finding:
failure signatures with run and job ids, root causes, workarounds, time lost,
and every item the operator asks to include ("put this in the retro"). Record
the exact words and time (UTC and Pacific) of each operator correction or nudge.

## Mine the session

The report must cover the whole release, not the last context window:

- Read the complete session transcript, including pre-compaction portions, and
  every subagent transcript (count `subagents/*.jsonl`, not `.meta.json`).
- Split the lead transcript into chronological quarters and the subagent files
  into halves; give each miner its own scratch directory. Miners return findings
  as text; the lead saves each result.
- Ask miners for: what happened with evidence (run ids, SHAs, PRs, error text),
  cost in wall-clock time, category, and an owner-mapped fix.

## Write the report

Answer the operator's standing question: everything that did not go well,
improvements, efficiency gains, bugs, misunderstandings, decisions the operator
had to nudge, and errors fixable with code or skill changes. Frame operator
errors as the skill or tooling change that would have prevented them. Omit
improvements the operator has already rejected.

Sections: outcome and identities (Release SHA, qualifying FRV, SDK
acknowledgement, publisher tag, closeout SHA), elapsed time with the largest
costs, run ledger, timeline, numbered findings (evidence, cost, improvements),
**operator nudges that should be defaults** (time, quote, default to encode,
owner), what worked, prioritized follow-up, and evidence and limits.

## Deliver to openclaw/tideclaw

- Read the target repository’s root and release-scoped AGENTS.md first.
- Path: `release/retrospectives/<version>.md`, with an archive row (newest
  first) in `release/retrospectives/README.md`.
- If the file exists (a handoff snapshot or an earlier part), append
  `## Part N` and keep every existing line byte-identical; ledger anchors pin
  physical line numbers.
- Commit the report before the ledger pass. After the ledger pass, change the
  report only with same-line edits or appends after the last anchored line.
- Check the PR state before amending; if it merged, open a follow-up PR.

## Update the issue ledger

`release/retrospectives/issue-ledger.md` is shared across releases:

1. Fetch `origin/main` right before the pass and list open retrospective PRs;
   new IDs start after the highest RRI on `main` and any range an open PR reserves.
2. Match each finding to existing entries by owner and invariant; add this
   release to their campaigns and pin source links
   (`<version>.md?plain=1#Lnnn-Lnnn`).
3. Add `RRI-NNN` entries for unmatched findings in the right category; update the
   header total, category counts, audit-snapshot pins, and the README summary.
4. Implement the edit as a rerunnable script with a `--check` mode that verifies
   every anchor's text, unique contiguous IDs, and count sums. A conflict with a
   concurrent retrospective means rebuilding on `main` and rerunning the script.

Validate in `openclaw/tideclaw` with the campaign's `--check` script and
`git diff --check`, following `release/AGENTS.md`. Keep reports and their
line-number anchors intact; do not run the old repository's skill-source
or website-rendering checks here. The PR body follows the problem, impact,
change, and evidence shape. ClawSweeper review is not required for
`openclaw/tideclaw` PRs; do not request it or wait for it.

## Follow through

`release/retrospectives/issue-ledger.md` is the canonical tracker for each
nudge-that-should-be-a-default and P0/P1 follow-up. Record its disposition there
and link scoped repair issues or PRs from the matching ledger entry and
retrospective PR. Implement skill and tooling fixes on `main`; release-process
changes then reach the active release branch per the shared release boundaries.

Unresolved follow-ups do not require a separate release-wide tracking issue.
Do not duplicate the ledger in an umbrella issue.

## Track in-flight fixes per agent

Use the [shared tracker issue body](https://github.com/openclaw/tideclaw/issues/11)
only for per-agent active claims and status linked to ledger entries, not a
second findings tracker or repository progress commits.
Before editing, freshly read the body and merge only your own section,
preserving other agents and your still-active batches; verify the result.
Once a batch is finished **and its durable ledger-update PR is merged**,
archive its outcome and evidence (including that PR) in a comment and verify it;
then freshly read the body, remove only your completed batch, and verify again.
Keep active, unmerged, or blocked work in the body. Do not close the tracker.
