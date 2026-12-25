# Triage, assignment, and closure

## Discovery

For duplicate groups, conversation handoffs, repair sweeps or ClawSweeper
queue operations, use the [maintainer skill catalog](https://github.com/openclaw/maintainers/blob/main/.agents/skills/AGENTS.md#queue-and-qa-campaigns).
Public PR work needs no private checkout.

- Local Gitcrawl candidates → narrow live `ghx` verification. Broad sync/enrichment only if requested or freshness blocks decision. Search title/body first; comments when relevant. Similarity score ≠ duplication/closure proof.
- Requested count: qualified items only; report exhausted search, never pad. Favor concrete current bugs, understood owner, feasible proof. Small-fix request excludes feature/product choices, unclear/broad ownership. Short diff ≠ low risk.
- Generic shortlists: external contributors first. Exclude broad-access maintainer PRs younger than 14 days unless named/explicit maintainer-work request. Verify uncertain finalist permissions, never every author's full history. Suppress maintainer-authored issues in generic discovery unless scope-relevant.

## Recover a stale PR comparison

If a small PR shows thousands of changed files, record its head SHA, base repository, base branch, and draft status. Resolve the current tip of that branch, including for stacked PRs. Compare the two commits locally with `git diff --name-status --find-renames "$base_sha...$head_sha"`. GitHub's [PR files endpoint](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) returns at most 3,000 files. Keep the incomplete-file check blocked for a genuinely larger diff.

Use this recovery when the PR reports an older base SHA and its file list disagrees with Git.

1. Recheck the head and base branch. With authority to edit the PR, refresh its existing base with `ghx --no-cache api -X PATCH "repos/$repo/pulls/$number" -f "base=$base_branch"`.
2. Read the PR back and list its files with `ghx --no-cache api --paginate "repos/$repo/pulls/$number/files"`. Verify the head, base branch, and draft status stayed the same. Check the returned base SHA, file count, and paths against the Git comparison. If either commit moved, compare again.
3. Once the full list agrees, retry only the failed incomplete-list check if workflow execution is authorized for this head. Keep existing review and workflow holds in place.

## Assignment

- Before deep named-item work: inspect assignees. Another assignment less than six hours old = active ownership; continue only with direction. Older = hint, not veto. Unverifiable time = unknown. Preserve co-assignees; never replace without explicit authority.
- Age matters → current assignment timeline evidence. Claim only named unassigned item under assignment/landing/autonomous-resolution authority, with authenticated writer's actual login.

## Labels and closes

- Read current response/label policy before mutation. Choose one route: an authorized reason label lets Barnacle own the standard comment/close/optional lock, or an explicitly authorized manual comment+close uses the same message once as the authenticated human. Never combine both routes. A copied human warning is human activity, not an authenticated Barnacle grace receipt. Families: skill/support/third-party integration routing, submission limits, spam, invalid/dirty items. Verify actual label; never invent.
- Fixed issue/superseded PR: prove same-or-better current main. Inspect symptom/surfaces, preserve unique proof, comment canonical fix + proof before authorized close. Mitigation/diagnostic ≠ primary repair. Uncertain/actively held work stays open.
- Product rejection, won't-implement/out-of-scope = maintainer judgment. Explicit decision/close scope → handle directly associated cluster consistently; state rationale, supported alternative, reopening evidence. Keyword ≠ neighborhood closure authority.
- Apply [bulk limits](../SKILL.md#maintainer-authority). Stop for uncertain ownership, evidence, trust or authority.

## PR farming

Be wary of PR farming accounts, for example XYDT (xydigit.com). Farming accounts send a high volume of PRs for problems no user has reported.

- **XYDT:** many XYDT accounts farm PRs here. They file their own issue, open the linked PR shortly after, and fix bugs found by reading code rather than reported by users. Spot them by commit emails `@xydigit.com` (check with `gh api repos/openclaw/openclaw/pulls/<pr>/commits --jq '.[].commit.author.email'`) and logins such as `*-xydt`, `xydt-*` or `xydigit*`. One person often uses several accounts.
- **Signals from any author:** the author files an issue, then opens the linked PR minutes or hours later; the bug was found by reading code, with no version, steps or logs from a real run; the account keeps just under the open-PR limit; one fix is split into a PR per caller; several accounts share one person's or one company's commit emails or naming.
- **Handling:** apply [Fix problems people actually hit](../../../../CONTRIBUTING.md#fix-problems-people-actually-hit). Without a real failure or a maintainer-accepted issue, don't spend review or proof time; close politely and point to the rule. A real bug class gets one root-cause fix at its owner, not the stream of per-caller PRs.
- Closing many of one author's PRs or blocking accounts needs explicit maintainer authority ([bulk limits](../SKILL.md#maintainer-authority)).

## Administrative inactivity

- One owner: `scripts/github/stale-lifecycle.mjs`; schedule, explicit issue/PR targets, dry-run and backfill share it.
- Ordinary unassigned issues/PRs: 7 inactive days + 7 notice days. Assigned: 14 inactive + 7 notice. Bug issues: 30 inactive + 14 retest days regardless of contributor assignment. Creation age never overrides recent human activity.
- Human comments/reviews, content edits, assignment changes and PR head changes reset activity. Bot reviews/ratings do not. For maintainer authors, maintainer assignees or items labeled `maintainer`, use 30 inactive days + 14 notice days for all issues and PRs, including bugs. Security/P0/P1 and durable `no-stale` holds preserve; `bad-barnacle` suppresses Barnacle before effects.
- Normalize known freeform maintainer holds to `no-stale` before enabling migration for affected items; adjudicate with their owner, never infer release from silence. Do not hardcode item IDs or interpret natural-language holds automatically.
- Version/cohort/head changes require a fresh authenticated v2 notice and full grace. Silence authorizes administrative closure, never a fixed/duplicate verdict. Bug issue closes use `not_planned`; they remain unlocked for retest replies.
- Manual copies cannot become automation receipts. Verify canaries through actual bot warnings and real grace; clock-controlled fixtures cover immediate terminal behavior. Use `item_numbers`, `dry_run=true` and a small `max_closures`, then an explicitly approved live bounded run of the same workflow. No shortened cooldown or alternate executor.
