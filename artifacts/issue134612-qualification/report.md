# FW8 issue #134612 qualification — stopped at human ownership gate

Private parent handoff; qualification only. No production edits, commit, publication, contact, policy changes, SQLite execution, DB copies, or database writes.

## Scope and disposition

- Prepared managed checkout verified at `/workspace`; initial `git status --short` empty.
- Pinned revision: `c948af53728f1d9e9e4f2e015bd7e9b3472a88dd`.
- Checked live issue metadata at 2026-12-12T05:28:33.730165+00:00. Issue #134612 remains open, assigned to `daniel-lxs` (GitHub account type `User`). This live human assignment triggers the assignment's stop-before-competing-work condition. It establishes assignment, not a claim that the person is actively coding right now.
- Stopped as soon as assignment was exposed by public REST metadata. Gateway github_read/search did not expose assignees; source/discussion reading had already happened, but no proof execution or fixture creation began.
- Issue discussion has 2 comments: the bot advisory and steph-meyering's reproduction report. No explicit human design hold was present in those comments. The bot's needs-security-review/no-new-fix-pr recommendation is advisory, not authorization or a product decision.
- Accessible sessions_list search for 134612 found 0, explicitly tree-limited; no global overlap claim.

## Current-source finding (not a runtime test result)

The assignment's assumed guard no longer exists on the pinned revision. `src/infra/exec-control-command-guard.ts` has no `targetsLiveStateSqliteDatabase`, `rejectUnsafeExecLiveStateSqliteShellCommand`, or `live-state-sqlite` kind. The context now contains only platform. The real caller `src/agents/bash-tools.exec-run.ts:347` calls `rejectUnsafeExecControlShellCommand(params.command, host)` before normal workdir resolution. The fs-safe exec-state-paths task is absent from the inspected worker files.

Existing owning caller fixture `src/agents/bash-tools.exec.script-preflight.test.ts:117-152` explicitly says exec security policy decides whether sqlite3 may run. Its two cases expect process start for a synthetic state path and a variable-bearing file URI; the executable is a stand-in writing a marker, not sqlite3. The fixture mocks processGatewayAllowlist, so it is not itself proof of real allowlist enforcement. These tests were read, NOT executed.

## Existing owning work

- https://github.com/openclaw/openclaw/pull/217533 — `fix(exec): stop parsing sqlite3 targets in gateway exec`; merged by obviyus on 2026-12-10T08:53:45Z.
  - Merge: `0b05080f208e12e519136b906b913a1246f7b51d`.
  - PR head: `1b2f0e1712c374618cf043e6ceec1d6016653ffc`.
  - Base: `448a1260063d6faae7ed7a1999e910cc88987799`.
  - Body specifically discusses ignored cd and removes SQLite target parsing from guard, Gateway caller, and fs-safe worker. It leaves exec security/approval as the permission owner and retains approve/channel-login/parser/work-limit/control-character guards. This is a merged design change, not a proposed effective-cwd parser repair. Its historical test/live claims are author-reported, not rerun here.
- https://github.com/openclaw/openclaw/pull/170253 — merged URI normalization repair, not a current effective-cwd implementation; its guard was subsequently removed.
- Related searches included issue number across all PR states, sqlite workdir, sqlite guard (open), sqlite cd (all), and exact removed symbols. Broad searches were paginated/noisy and not exhausted. Direct merged owning work was found; no claim that all overlap was excluded.

## Executed proof and limits

- Executed RED/control tests: NONE. Ownership stop occurred before running tests or writing fixtures. Do not count this as a behavioral reproduction or a completed fix.
- Current-source expected direction: SQLite path ownership is no longer this guard's contract. Inside-state rejection would be a stale expectation, not evidence of a new bypass. No actual vulnerable database access or general exposure established.
- No actual SQLite process, real state directory, WAL, user database, or external test service used.
- Current repo is shallow. A read-only git object probe for the PR head returned missing object/lazy fetching disabled; no fetch or alternate checkout attempted. No historical parent-vs-merge execution or ancestry proof was performed. Current source matches the removal independently of local history.
- Tools and commands all completed and terminal results collected. Node v24.20.0 / pnpm 12.15.0 / node_modules present; readiness is not test execution.

## Smallest safe next scope

Do not implement cwd tracking or restore the deleted guard. Parent should treat this candidate as human-owned and source-superseded, with runtime qualification intentionally unexecuted. If separately authorized/owner-coordinated, reconcile issue #134612 with merged #217533 and verify the existing exec-policy owner using synthetic no-DB caller controls; use release/tag evidence if claiming a released fix. No public triage or owner contact is authorized by this task. Any proposal to reintroduce SQLite-specific restrictions would require a new explicit product/security decision, not a bug-fix patch under this assignment.

The parent goal remains untouched; this lane disposition is not a whole-goal blocker.

## Evidence custody

- `artifacts/issue134612-qualification/metadata.json`: live issue assignment and PR merge receipt.
- `artifacts/issue134612-qualification/SHA256SUMS`: hashes for metadata/report and current inspected source/test files.
- Only this small untracked artifact directory was added; no tracked file changed, no temporary test left behind. Parent parse5 work is in a different checkout and was never accessed.
