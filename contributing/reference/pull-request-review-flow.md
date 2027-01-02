---
summary: "How Barnacle and ClawSweeper feedback helps move OpenClaw pull requests through review."
read_when:
  - Preparing local review before opening or updating a PR
  - Following up after Barnacle or ClawSweeper feedback
  - Asking ClawSweeper for review
  - Debugging Barnacle, ClawSweeper, stale labels, or auto-closures
title: "Pull request review flow"
sidebarTitle: "PR review flow"
---

This page explains the review flow after you open or update an OpenClaw pull
request: what Barnacle and ClawSweeper do, how to improve the PR from their
feedback, and what to check when automation stays quiet.

Barnacle and ClawSweeper help maintainers keep the review queue usable. They do
not replace maintainer judgment.

## Simplification before publication

Before opening your own PR or pushing substantial repairs, compare the complete
diff against the target merge base. Read the request and existing evidence.

1. Try removing the largest new decision. Which caller would get the wrong
   result? Check callers, history and supported upgrades. Remove unused paths.
   If the dependency is unclear, keep it and explain the uncertainty.
2. Check the remaining design. Keep policy in one place, preserve distinct
   transport behavior and migrations, and remove unrelated changes. Keep a
   shared change together with the callers it migrates.
3. Keep distinct failures and independent contracts. Check what a fixture
   actually does, including helpers called indirectly. Simplify setup before
   cutting a useful assertion. Investigate failures before dropping coverage.
4. Repeat the reproduction and affected checks after edits. Verify that retired
   paths are unreachable and remaining callers still work. Reuse evidence for
   unchanged inputs.

Compare production and test changes separately against the merge base. Explain
why any new machinery is necessary. Record the base and resulting head, what
unnecessary machinery was removed, and the behavior and distinct regression
coverage retained. A justified no-change result is valid; explain why the existing
shape is the smallest complete fix. After later repairs, revisit the changed
owners and refresh the evidence that those edits affect.

This authoring requirement applies to native and managed publication routes.
The reviewer inspects the actual candidate and supporting evidence before calling
it ready. Passing tests, ordinary code review, reading this checklist, or repeating an
author's completion claim does not establish that the pass happened. Review-only
authority permits inspection and findings, not edits.

## Local review before a PR

Choose one local review route before asking for review. Complete the change and
its focused validation first, then address actionable review findings together.

| Author      | Review route                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Maintainer  | Run local ClawSweeper on the final committed range. If it is unavailable, run local autoreview, then request one hosted ClawSweeper review when the PR is ready. |
| Contributor | Local autoreview is strongly encouraged. Local ClawSweeper is an optional alternative with its own setup and model usage.                                        |

For this route, maintainers are organization owners or people with effective
repository `maintain` or `admin` access. Organization membership or repository
`write` access alone does not qualify.

A completed local ClawSweeper review does not require routine autoreview or a
duplicate hosted review. This route does not replace required independent
review, CI, security approval, release review, or the native maintainer workflow.
Maintainers may request missing review or validation evidence before reviewing
a contributor PR.

Every route reviews against the repository's `AGENTS.md` rules. Report as P1
any change that checks authority again after a turn or request starts, such as
an `assertCurrent()`-style re-check or a tool-time owner check. The rule and its
exceptions are "Decide authority once" in the root `AGENTS.md`.

### Set up a local reviewer

- **Autoreview:** follow the public [shared setup](https://github.com/openclaw/agent-skills#shared-autoreview)
  and [autoreview skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview).
  Read the full installed skill. After source updates, reinstall copy-mode skills
  using that setup guide. The helper's `--version` identifies its content, not a
  release or trusted proof of execution.
- **ClawSweeper:** use the public [source-checkout setup and local skill](https://github.com/openclaw/clawsweeper/blob/main/.agents/skills/local-clawsweeper-review/SKILL.md).
  Its committed-range mode requires a clean checkout. Follow the documented
  target-directory and base selection instead of changing the branch under review.
  This is a source workflow, not an npm or Homebrew package installation.
  To keep compact history, [opt in on the first review](https://github.com/openclaw/clawsweeper/blob/main/.agents/skills/local-clawsweeper-review/SKILL.md#choose-history-before-the-first-review).
  For PRs, read `reports[].review_action` in JSON or `review_action=` on stderr.

Both tools use the configured model service. Send only material you are
authorized to share with that service. Local review also works from fork
checkouts without adding fork workflows, labels, or repository configuration.

### Report the actual review

Keep the PR description focused on the problem, change and impact. Record the
review tool, reviewed range or snapshot, coverage, outcome and unresolved
findings in the review record. If readers need those details, link a public
review or summarize them in the discussion. Describe any remaining risk in
the PR itself.

A smoke run, filtered result, failed run, or incomplete review is not a clean
review of the complete change. Describe unavailable tools and remaining gaps
instead of claiming success. Never switch tools to hide findings or bypass a refusal.

Local summaries are self-reported evidence. A hash or version does not attest
that a review ran or replace separately required hosted checks.
Keep credentials, private paths, and unrelated report contents out of public PRs.

Check for a queued or running review of the current range before requesting one.
Batch fixes, tests, and PR-body updates before requesting another
review. A small edit alone is not a reason to start another hosted run.
When the reviewed code or base changes, check what the existing result still
covers and refresh the applicable review before claiming it covers the new range.

## Barnacle

Barnacle applies fixed rules to GitHub triage. It looks for known queue-management
cases and responds with labels, comments, or closures.

Barnacle may act when:

- a docs-only, test-only, refactor-only, CI-only, or infra change lacks linked
  maintainer context;
- a change looks like it belongs in ClawHub or a plugin instead of core;
- a branch carries unrelated work;
- an author has more than 20 open PRs.

Barnacle runs from trusted repository workflow code. It does not check out or
run contributor code.

Most routing labels are maintainer or automation signals, so contributors do
not need to add labels themselves.

## ClawSweeper

ClawSweeper is the AI-assisted review and maintenance bot for OpenClaw
repositories. It can review PRs, evaluate proof, and leave durable review comments.
Repair and automerge commands are retired.

A positive ClawSweeper result is supporting evidence, not maintainer approval.
Maintainers still decide whether and when a PR is ready to merge.

ClawSweeper is queue-based. When the repository enables automatic review, it posts a short
receipt when you open a non-draft PR or mark a draft ready for review. The review
itself still waits for a queue slot. Do not expect an immediate review after opening a
PR or adding a review request. Label updates after a ClawSweeper run can also
take time.

The initial automatic review runs once. Later pushes, description edits,
and reopens do not start another review on their own.

A successful source-event workflow does not prove that a review started or covers
the current head. Intake can return `deduped: true` with
`dedupe_reason: review_request_required` after the automatic review allowance is
consumed. That refusal occurs before allocating a new queue revision.
Check for a separate active request instead of treating this response as a queued review.

Maintainers can also request a review with commands. When the selected
route, a maintainer, or the user requires another hosted review, complete the branch,
PR description, and proof first. Request it with one new PR comment:

```text
@clawsweeper re-review
```

PR authors can also use `@clawsweeper re-run`; users with repository write
access can use either command on any open item. The plain
`@clawsweeper review` command is maintainer-only. Be patient: asking again
before the requested changes are present just adds queue noise.

When the user explicitly requires hosted review, check that the resulting review
covers the current head and PR description. Intake success alone does not satisfy
that request. Otherwise, follow the native workflow's advisory ClawSweeper policy.

When ClawSweeper leaves review conversations, treat them like normal review
feedback and use the follow-up checklist below.

If a human contributor or maintainer has taken over the PR and is actively
working on it, do not summon ClawSweeper or otherwise work on the PR at the same
time. Let the human review or repair finish first. If activity stops, check
whether the author was asked to provide proof or make other updates.

## Improve a PR during review

In local and hosted ClawSweeper reviews, P3 advice and rating guidance alone
don't warrant more edits or a re-review. When a successful, current review says
to hand off, check that blockers are resolved, required checks pass, and proof
is current. Then stop iterating and leave the PR for maintainer review.
Handoff is not merge approval.

1. In hosted ClawSweeper feedback, check **Next action** and the requirements
   under **Before merge**.
2. Push fixes for real blockers and explain any disagreement with reviewers.
   Update the PR description when the problem, solution, impact or known limitations change.
3. Provide the required proof in the discussion or link the relevant result.
   Follow any specific evidence requirements for the change.
4. Resolve addressed review conversations yourself. Reply and leave a
   conversation open only when you need maintainer or reviewer judgment.
5. Ask for a re-review only when needed and after the branch, PR description,
   evidence, and relevant CI results are current. Check for a pending request first.
6. Keep discussion on the PR when possible. Move to `#clawtributors` on Discord
   only when the PR needs maintainer coordination, automation appears blocked,
   or the next decision is hard to settle in GitHub comments. Include the PR
   link, current status, and the specific question or remaining evidence.

Keep the PR body current. Comments help with discussion, but the PR
description should stand on its own for maintainers and contributors.

`status: ⏳ waiting on author` means the next action is with the PR author:
update the branch, PR description, proof, or reply with the missing context
before asking for another review.

Useful evidence includes focused test output, CI results, screenshots,
recordings, terminal output, live observations, redacted logs, or artifact
links. For visual changes, follow the [screenshot completion gate](../../.agents/skills/openclaw-pr-maintainer/references/media.md#screenshot-completion-gate).
For proof files, prefer linking CI artifacts, GitHub-uploaded screenshots or
recordings, or a short redacted log excerpt. Do not commit generated proof files
unless they are part of the actual docs, tests, or product change.

For behavioral changes, use the [boundary-proof guide](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/writing-tests.md#prove-behavior-at-the-owning-boundary)
to review production-path, provider-request, and failure/reconstruction evidence.

Redacting sensitive data is the contributor's responsibility. Remove secrets,
tokens, private URLs, user data, and unrelated logs before posting proof.

OpenClaw also uses a separate [Barnacle inactivity lifecycle](../ci/scheduled-workflows.md#barnacle-inactivity-lifecycle).
If your PR is [waiting for a maintainer](../ci/scheduled-workflows.md#waiting-for-a-maintainer)
for review, a proof decision or CI authorization, you don't need to post a
keepalive. Barnacle pauses inactivity notices and closure for verified handoffs.
When the next step returns to you, you get a fresh inactivity window and full
notice grace. Advisory labels and a reviewer request alone do not pause the clock.

## Maintainer review artifacts

`scripts/pr review-artifacts-init <PR>` writes `.local/review.json` for the
current reviewed head. Its defaults are structurally valid and explicitly
unfinished: `NEEDS WORK`, `performed: false`, empty evidence arrays, and
`tests.result: "not_run"`. Initialization preserves an existing artifact stamped
for the same PR and head, so it does not rewrite an older or partially filled
review.

Fill the JSON with review findings and evidence, then run
`scripts/pr review-validate-artifacts <PR>`. JSON owns the review; validation
prints its summary, and an existing `.local/review.md` is not authoritative.
Keep enum values bare, without annotations such as `(allowed: ...)`:

| Field                              | Accepted values                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| `recommendation`                   | `READY FOR /prepare-pr`, `NEEDS WORK`, `NEEDS DISCUSSION`, `NOT USEFUL (CLOSE)` |
| `findings[].severity`              | `BLOCKER`, `IMPORTANT`, `NIT`                                                   |
| `nitSweep.status` (optional sweep) | `none`, `has_nits`                                                              |
| `issueValidation.source`           | `linked_issue`, `pr_body`, `both`                                               |
| `issueValidation.status`           | `valid`, `unclear`, `invalid`, `already_fixed_on_main`                          |
| `behavioralSweep.status`           | `pass`, `needs_work`, `not_applicable`                                          |
| `behavioralSweep.silentDropRisk`   | `none`, `present`, `unknown`                                                    |
| `tests.result`                     | `pass`, `fail`, `not_run`                                                       |
| `docs`                             | `up_to_date`, `missing`, `not_applicable`                                       |
| `changelog`                        | `required`, `not_required`                                                      |

The `simplification` record contains `performed`, `head`, `summary`, and an
`evidence` array. New templates start with `performed: false` and no evidence.
READY requires `performed: true`, the exact reviewed commit in `head`, a nonblank
summary of the reduction or justified no-change result, and nonblank supporting
evidence entries. A claimed completed pass must meet those requirements even when
other findings keep the review at NEEDS WORK. Existing active READY artifacts without
this record need an actual simplification assessment, not an automatic stamp.
Authenticated historical baseline reconstruction retains the older validation
contract when archived records have no simplification field. Their signed,
hash-bound bytes must not be rewritten. This compatibility path does not make an
old review a current assessment; fresh READY and proof-publication decisions still
require current-head simplification evidence.
Proof-only correction publication also requires completed simplification before
binding the review bytes. The proof may stay pending; a later acceptance must not
need to rewrite the simplification assessment in that published review.

The record belongs to the existing review; it is not a second approval service.
Changing the reviewed head invalidates an older simplification record. Evidence
for unchanged inputs can be reused after inspecting the current diff and recording
why it still applies. Validation checks completeness and head identity, not the
truth or quality of the analysis. The reviewer remains responsible for that judgment.

`nitSweep` is optional and omitted from a fresh template. If supplied, it requires
`performed: true`, a status consistent with the NIT findings, and a non-empty
summary. Required issue and behavior summaries must also be non-empty, and each
finding needs a severity. Structural validity does not authorize preparation:
`READY FOR /prepare-pr` still requires completed issue and behavior review,
resolved substantive findings, and the applicable runtime proof. When the review
records `docs: "missing"`, it is refused just like failing tests: update the user
docs or record why none are needed (`docs: "not_applicable"`) before preparing.
Enforcing [`AGENTS.md`](../../AGENTS.md) user-docs updates needs no new policy;
the review already records the answer and must honor it.

When a bounded investigation cannot establish or complete a safe fix for a local
test failure, preserve `tests.result: "fail"` and record
`tests.investigatedLocalFailures`. Its `head` must be the exact reviewed commit.
Its nonempty `failures` array records each original `failure`, nonempty string
arrays of `reproductionAttempts` and `evidence`, and a nonempty
`remainingUncertainty`. Describe the commands and observed outcomes, and reference
the evidence recorded in the PR. A passing replay does not prove a fix.

This completed investigation can accompany a READY recommendation without
turning the failed proof into a pass. Substantive findings, behavioral review,
required CI, security checks, and enforced reviews remain independent gates.
Use `tests.preExistingCi` only for its separate, attributed CI-failure workflow;
local investigation does not authorize a CI exception.

## When automation stays quiet

Automation may stay quiet when a maintainer is already handling the item, a
review request is still queued, the event is routine, or the
ClawSweeper lane is not configured for the requested action.

It may also avoid action when a trusted workflow would need to run untrusted
contributor code. In that case, maintainers use normal review or a safer
workflow instead.

## Troubleshooting

Maintainers can set `OPENCLAW_PR_TOOLING_ROOT` to a full checkout of this repository
to source materialized `scripts/pr` dependencies independently of a primary checkout parked
on another branch. The environment setting takes precedence over
`git config openclaw.pr.toolingRoot /path/to/tooling-checkout` in the primary
checkout; without either, dependency sourcing stays unchanged. Versions must
match the wrapper's trust-anchor manifest. On mismatch, a separate clean `main`
tooling checkout is fetched, fast-forwarded, and installed with
`pnpm install --frozen-lockfile` once, then rechecked. Dirty or non-main tooling
checkouts are refused with repair guidance; the primary checkout is never
refreshed. The setting applies at both dependency materialization handoffs;
in-place wrappers keep their checkout's dependency context. Wrapper code selection
and trust stay unchanged.

Set `OPENCLAW_PR_GIT` to an absolute Git executable path if the host's default Git
is broken. The wrapper checks Git with a 10-second deadline and prints the selected
path and Xcode recovery hint on failure. API rate-limit failures identify the
resource used and show both GraphQL and REST core balances and reset times.

If ClawSweeper does not respond immediately, wait before retrying. The service is
queue-based, and repeated comments or label changes can make the thread harder
to review without making the queue faster.

Before asking for help, check:

- the PR description is current;
- the latest commit contains the requested change;
- CI has finished, or the discussion explains why any remaining failure is
  unrelated to the PR;
- the latest review request was made as a PR comment:
  `@clawsweeper re-review`;
- a maintainer or contributor is not already actively working on the PR;
- the latest request is not still within the normal ClawSweeper queue delay.

If there is still no ClawSweeper response several hours after the PR is current,
or if the PR appears blocked by automation, ask in `#clawtributors` on Discord.
Include the PR link, what you expected, when you asked, and what changed since
the last bot comment.

## Forking the automation

Projects that want similar review automation can study or fork ClawSweeper:

- [openclaw/clawsweeper](https://github.com/openclaw/clawsweeper)
- [ClawSweeper docs](https://clawsweeper.bot/)

## Related

- [Contributing](https://github.com/openclaw/openclaw/blob/main/CONTRIBUTING.md)
- [CI pipeline](../ci.md)
