# Release changelog generation

## Workflow

1. Confirm the release branch and exact history target:
   - `git fetch --tags origin`
   - confirm clean `git status -sb`
   - record `git rev-parse HEAD` as the history target
   - record the Full Release Validation run id and attempt when qualification already exists
   - finish pending product/version/backport changes before freezing final source; refresh the inventory for actual changes
2. Audit history, including direct commits:
   - `git log --topo-order --date=iso-strict --pretty=format:'%h%x09%ad%x09%s' <base-tag>..<target-ref>`
   - `git log --topo-order --grep='(#' --date=short --pretty=format:'%h%x09%ad%x09%s' <base-tag>..<target-ref>`
   - Include every commit reachable from the target but not the base, including merged side branches. Resolve PR associations before deduplicating and subtracting shipped records; retain the existing revert exclusions.
   - also inspect `--since='24 hours ago'` when main moved during the release.
3. Generate the complete contribution record and editorial manifest before
   writing grouped prose:

   From the release worktree, set `TOOLING_ROOT` to the absolute path of a
   trusted, current `main` checkout.

   ```bash
   node "$TOOLING_ROOT/.agents/skills/openclaw-changelog-update/scripts/verify-release-notes.mjs" \
     --base <base-tag> \
     --target <target-ref> \
     --release-branch <canonical-release-branch> \
     --main-ref origin/main \
     --version <YYYY.M.PATCH> \
     --manifest /tmp/openclaw-release-<YYYY.M.PATCH>.json \
     --write-ledger
   ```

   For a read-only historical audit, add `--source-ref <tag-or-sha>` to select
   the immutable initial notes through the shared release-changelog resolver.
   It resolves the supplied ref once and records the exact commit, entry and
   record paths in `changelogSource` in the manifest and JSON result. The default
   remains working-tree notes; `--target` alone does not select notes. A selected
   docs mirror still fails the initial-format guard. `--source-ref` cannot be
   combined with `--write-ledger`, and manifest/snapshot outputs cannot alias
   source artifact paths. This produces an accounting proposal, not approval of
   final counts, editorial content or credits; never initialize or copy notes
   to manufacture a historical source.

   For beta generation, use `--version YYYY.M.PATCH-beta.N` and omit `--base`
   on the first inventory run. Start an exact-version section with Highlights,
   Changes and Fixes using the shared writer; generate the delta manifest, then
   write prose for that range only. Subsequent runs use the captured npm baseline
   tag explicitly (not only a divergent range's merge-base SHA). Do not query npm again after publication or overwrite the
   cumulative stable entry. Regenerate cumulative stable notes at stable prep.

   Add repeatable `--release-provenance '<40sha> -> #PR[, #PR]'` inputs when
   release commits cannot carry provenance metadata. These use the same exact
   marker grammar and source validation as commit-body markers. A merged
   release-branch original is valid only while no corresponding current-main
   forward-port exists; its GitHub merge commit pins the original source.

   Discovery reads merge PR numbers and cherry-pick origins from Git, verifies
   merge SHAs against GitHub PR metadata, and reuses that metadata for ledger
   credit and issue references. Metadata is fetched up to 100 numbers at a time.
   Only unresolved commit associations use commit lookups. The verifier reports
   this fallback work and stops rather than silently dropping history if it
   would exceed 500 distinct commits or 50 batches, including pagination.
   Check the history and release boundary or supply missing release provenance
   before retrying; do not replace a divergent shipped tag with a merge base.

   The verifier automatically reuses public GitHub GraphQL responses from an
   exact base/target SHA snapshot under the worktree's git metadata. Iterative
   rewrites at the same target avoid repeated network discovery; a changed
   query shape requires a first fetch. Use `--refresh-github-snapshot` after
   suspect API data, `--github-snapshot <path>` for an explicit artifact, or
   `--no-github-snapshot` for a live-only audit. Within an audit, successful PR
   and issue reads are shared across passes; missing references are queried
   again. GitHub release bodies are always read live.
   Historical issue recovery:
   unavailable historical issues may be recovered from an immutable snapshot with explicit
   `--historical-issue-snapshot <path>` and
   `--historical-issue-snapshot-sha256 <sha256>` inputs. Supply the original,
   immutable canonical snapshot and its independently retained digest, never a
   retargeted snapshot. This evidence reader is separate from exact-range live
   caching; output paths must not alias its input. The repository must match,
   and the original historical range must be contained in the current range.
   Cumulative releases may use the uniquely matching committed historical
   contribution record; its original audited base and target remain unchanged.
   Recovery requires exact issue-specific GitHub `NOT_FOUND`, a historical human
   reporter with complete, unique reciprocal closing-PR evidence, and a committed
   contribution row preserving that issue and reporter. The row's exact audited
   range must cover the included PR's merge or one unambiguous release adaptation
   with the exact merge-title suffix and either `Source commit: <full-sha>` plus
   same-repository `Source PR: https://github.com/openclaw/openclaw/pull/<number>`
   markers, or one standard `(cherry picked from commit <full-sha>)` trailer.
   Conflicting origin markers are rejected.
   The PR must still resolve with the same author, merge SHA, and merge time;
   its live closing-issue edge may have disappeared with issue visibility.
   Partial historical connections, conflicting identities/relationships,
   unrelated missing references, and authentication/rate/transport errors fail
   closed. Current matching issue data wins without historical replacement.
   Recovered issues appear in the manifest and verification result as
   `recoveredIssues` with historical identity, snapshot digest/range, ledger
   target, canonical PR/merge, and covered release commit. Their retained reporter
   credit stays bound to that PR, never presented as newly verified authorship.
   Alternatively, repeat `--historical-issue-event <issue>:<pr>:<event-id>`
   for in-range closing PRs when an archived snapshot cannot be admitted. This
   option does not combine with historical snapshots. The IDs are selectors,
   not proof: the verifier reads the authenticated same-repository closure event
   and full issue timeline from GitHub, and checks the timeline closure, PR
   cross-reference, and merge commit reference. The exact GraphQL miss, live
   merged PR, and one active merge or exact cherry-pick with the closing
   reference must agree. When the verified closing merge itself is the audit
   target, its exact SHA establishes range coverage even if GitHub records the
   merge and closure after the Git committer timestamp. Cherry-picks still
   require both GitHub timestamps to fit within the audit target. No cache or
   local evidence file substitutes for those REST reads. The manifest retains
   the event and timeline URLs with the reporter credit, canonical PR/merge, and
   covered release commit.
   Explicit `CI #`, `CI run #`, `Actions run #`, and `workflow run #` references
   in active source are classified separately only when issue/PR resolution
   fails and a live same-repository Actions lookup confirms the exact run ID.
   Any ordinary occurrence of that number in active source, notes, or the
   contribution record remains a strict issue/PR requirement. Confirmed runs
   appear as `workflowRuns` in verification output and the manifest, never as
   PR associations or contributor credit.
   Only GitHub `NOT_FOUND` references confined to contextual commit-body text, absent from subjects, closing references, provenance, and notes/records, and below the highest resolved number may be omitted and reported as manifest `unavailableReferences` without credit.
   - the manifest is the required input to the rewrite, not an after-the-fact
     audit; it contains every referenced PR, eligible contributor credit,
     inline issue context, every direct commit, and an editorial-eligibility
     classification for PRs and direct commits
   - schema version 3 is the required ephemeral manifest contract. Regenerate
     older manifests; version 2 is not a supported downstream-reader boundary
   - for a historical backfill, add `--seed-ref <pre-backfill-ref>` once so
     contribution records from the prior changelog are retained even when an
     older merged commit omitted its PR number; the verifier excludes records
     for work reverted after the base tag, including beta work reverted before
     the stable release
   - generated provenance reports in-range PRs separately from retained
     seed-only PRs, then states the unique row total. A PR present in both
     inventories counts as in-range; never describe the seed-inclusive total
     as work merged in the current release range
   - the selected release tag is automatically a shipped subtraction boundary.
     Add repeatable --shipped-ref tags only for additional published boundaries.
     The shared baseline owner unions explicit historical PR rows through the
     selected release, ignoring Unreleased and future sections. Stable boundaries
     do not treat beta draft sections as shipped. Existing canonical main PR
     identities are retained; recorded release carriers can map to target-history
     originals through exact cherry-pick/forward-port provenance or a unique
     normalized-subject match with the same author and an overlapping changed
     path. Contextual issue references and title-only similarity never establish
     shipped membership. The manifest and record retain the selected tag and the
     exact excluded PR inventory/count for deterministic candidate validation.
   - missing legacy contribution metadata produces explicit diagnostics and retains
     uncertain contributions, rather than inventing completeness, scraping prose,
     silently dropping work, or rejecting otherwise valid divergent histories.
     Review those diagnostics before publication: conservative retention can leave
     duplicates. Old historical `merged PRs` totals may be stale: report that
     explicitly and use their recorded rows, never the declared total. Selected-release
     and canonical historical provenance, duplicate rows, forged counts and
     exclusions without shipped evidence remain integrity checks.
   - source PR discovery bounds GitHub commit associations to the selected target
     history, or the frozen main history for canonical carriers. A contextual
     source reference becomes a contribution only when its merged commit is
     reachable in the target history and its merge time is within the target.
     Keep all references resolvable, but do not promote unrelated PRs merely
     because they merge while release preparation continues. Explicit seeds
     retain their historical membership and remain seed-only unless independently
     proven in-range. Resolve every association page; existing canonical,
     cherry-pick, and provenance contracts remain authoritative.
   - explicit multi-commit reverts require a revert subject and one standalone
     `Reverts <full SHA> and <full SHA>.` declaration (comma-separated lists
     with final `and` also work). The exact ending ` to restore the previous behavior.`
     is accepted. Duplicate, abbreviated, embedded, or repeated declarations do
     not establish reversal. Each named commit must be a single-parent ancestor,
     and reverse-applying all named patches must reproduce the complete revert
     tree. Recognized declarations that fail this proof stop verification. Proof
     uses private Git index/object storage without hooks or external diffs;
     canonical single-revert and revert-of-revert accounting stays intact.
   - canonicalize backports to the original merged PR on `main`: explicit
     cherry-pick origins win, then a unique normalized-subject match requires
     the same author and an overlapping changed path. Suppress release/backport
     PRs whenever the corresponding main PR exists on current `origin/main`.
     Keep a release-branch PR only when that change landed there first and has
     not yet been forward-ported to `main`
   - read the manifest before editing `### Highlights`, `### Changes`, or
     `### Fixes`; do not carry old grouped prose forward without re-auditing it
   - inspect linked PRs/issues or diffs for ambiguous commits. Direct commits
     are editorial input, not public ledger rows; infer material user outcomes
     from subject, body, touched files, tests, and nearby commits

4. Rewrite one selected release section only:
   - beta: `## YYYY.M.PATCH-beta.N`, containing only changes since the captured npm beta baseline
   - stable: `## YYYY.M.PATCH`, cumulative since the previous stable baseline
   - do not leave a stale `## Unreleased` section above the target release
   - if `Unreleased` contains release-bound notes, fold them into the target
     section instead of deleting them
5. Section shape:
   - `### Highlights`: 5-8 bullets for stable, 0-8 for a beta delta; do not invent highlights for small backport betas
     - include only a clear user-visible capability or workflow unlock, a
       material reliability/safety fix, a broad cross-surface improvement, or
       a release-defining integration/compatibility milestone
     - every highlight must say what changed for a user in one sentence; use
       one user story per bullet and group its supporting PRs
     - exclude tests, CI, refactors, docs, catalog churn, and implementation
       detail unless the outcome is a material install/update, data-safety, or
       widely visible user improvement
   - `### Changes`: new capabilities and behavior changes
   - `### Fixes`: user-facing fixes first, grouped by impact and surface
   - group related changes/fixes by surface and user impact; avoid one bullet
     per tiny commit when several commits tell one user-facing story
   - `### Complete contribution record`: generated PR-first record after the
     grouped prose; it is the exhaustive accounting surface, not a second
     release summary
6. Preserve verified attribution:
   - PR authorship comes from the canonical GitHub PR, never the release commit
     author, committer, or backport operator. Resolve coauthors from that PR's
     original merge commit; release-carrier trailers and contextual mentions
     do not establish credit on another PR
   - rebuild generated thanks from PR, original coauthor, and linked-reporter
     evidence. Seeds retain membership and references, not unverified old
     thanks. Regeneration replaces stale generated credit in records and grouped
     prose; verification rejects both missing and unsupported credit
   - when a vanished PR meets the existing exact-SHA recovery contract, retain
     its recorded thanks as historical credit without inventing a PR author
   - keep `#issue`, `(#PR)`, `Fixes #...`, and `Thanks @...`
   - every human-authored merged PR represented by a user-facing entry needs
     its PR ref and `Thanks @author`, even when the PR had no linked issue
   - every human issue reporter for a `Fixes #...` or referenced bug issue
     represented by a user-facing entry needs `Thanks @reporter` unless the
     same handle is already thanked in that bullet
   - every human `Co-authored-by` contributor on represented user-facing work
     needs `Thanks @handle` when a GitHub handle is known
   - when grouping multiple PRs/issues in one bullet, include every relevant
     PR/issue ref and every human contributor handle in that same bullet
   - multiple `Thanks @...` handles in one bullet are expected; do not drop or
     collapse contributor credit just because the note is grouped
   - if one grouped bullet covers both direct commits and PRs, keep all PR refs
     and thanks, plus any issue refs and human credit from the direct work
   - issues remain normal inline `#NNN` references. Do not add a separate
     linked-issues inventory. The generated PR record keeps source issues
     inline as `Related #NNN` on the PR that shipped them
   - when backfilling an older linked-issues inventory, preserve reporter
     credit inline for every GitHub-confirmed closing PR relationship. Do not
     infer a PR relationship from a generic cross-reference event, invent an
     unrelated PR link for a standalone report, or recreate the retired
     inventory
   - the complete contribution record lists every verified in-range PR and
     explicitly retained seed-only PR exactly once as `**PR #NNN**`. Discovery
     preserves canonical/cherry-pick provenance and requires frozen-history
     membership for contextual references; inline context alone cannot create a
     contribution row. It preserves author/co-author credit and any issue
     references in the original title
   - the provenance arithmetic and unique total must match the rendered PR
     rows exactly; candidate validation rejects malformed or forged counts
   - direct commits remain in the manifest with GitHub-resolved author,
     co-author, issue, and editorial-eligibility data. They inform grouped
     prose but are never rendered as a public `#### Direct commits` dump. Add
     direct-commit credit to a grouped bullet only when it shares an explicit
     closing issue reference or at least two distinctive subject terms
   - the verifier rejects ordinary `docs`, `test`, `refactor`, `ci`, `build`,
     `chore`, and `style` PRs in Highlights, Changes, or Fixes. An explicit
     Conventional Commits `!` marker makes any type editorial-eligible; include
     its verified user-facing breaking change and migration guidance with the
     original PR ref and credit. Keep other internal contributions only in the
     complete PR record
   - classify conventional titles from their declared type and scope, not
     incidental words such as `doc` or `build` in their descriptions. For
     untyped titles, retain internal-work signals such as `QA`, `test`, `docs`,
     `refactor`, `lint`, or `CI`; eligibility never replaces the source audit
     that establishes a user-visible outcome
   - do not add GHSA references, advisory IDs, or security advisory slugs to
     changelog entries or GitHub release-note text unless explicitly requested
   - credit verified human authors, including maintainers such as `@steipete`.
     Never thank bots, known automation accounts such as `@steipete-oai`,
     `@claude`, `@codex`, `@openclaw`, or `@clawsweeper`
   - do not use GitHub's release contributor count as the source of truth; the
     changelog must carry the complete human credit set itself
7. Sorting preference:
   - security/data-loss and content-boundary fixes
   - transcript/replay/reply delivery correctness
   - channels and mobile integrations
   - providers/Codex/local model reliability
   - install/update/release path reliability
   - performance and observability
   - docs and contributor-only/internal details last or omitted
8. Keep bullets single-line unless existing file style forces otherwise. Avoid
   internal release-process noise unless it changes user install/update safety.
9. Check release-note side conditions:
   - inspect `src/plugins/compat/registry.ts`
   - inspect `src/commands/doctor/shared/deprecation-compat.ts`
   - if a deprecated compatibility record reaches `removeAfter`, remove it when
     proven safe or move it to `removal-pending` and record the blocker; keep a
     due `removal-pending` record only until its documented conditions are met
10. Validate and ship:

- after the manifest-driven rewrite, regenerate and verify the complete
  contribution record before committing:
  ```bash
  node "$TOOLING_ROOT/.agents/skills/openclaw-changelog-update/scripts/verify-release-notes.mjs" \
    --base <base-tag> \
    --target <target-ref> \
    --main-ref origin/main \
    --version <YYYY.M.PATCH> \
    --manifest /tmp/openclaw-release-<YYYY.M.PATCH>.json \
    --write-ledger
  ```
  If the manifest audit used historical event recovery, pass the same
  `--historical-issue-event <issue>:<pr>:<event-id>` selectors again on this
  final `--write-ledger` invocation. Recovery is scoped to each invocation.
- the command fails when any `#NNN` reference in release history or the
  rendered release section cannot resolve, when reverted work is presented
  as shipped, when a source PR is absent from the contribution record, when
  direct commits are rendered as a public record dump, when non-editorial
  PRs appear in grouped prose, or when an eligible PR author or known
  co-author is missing from that PR's `Thanks @...` credit, or unsupported
  credit appears in its record or represented editorial bullet. It also fails
  before history collection when `--base` is not an ancestor of `--target`
  unless the base is a captured shipped release tag with its recorded subtraction
  inventory (both stable and beta support divergent tags),
  when `### Highlights` violates the selected stable (5-8) or beta (0-8)
  top-level bullet budget, or when the existing prose/record names a PR outside the source
  range. Only an explicit `--seed-ref` may add historical PR inventory; an
  explicit repeatable `--shipped-ref` may subtract PRs proven present in a
  prior shipped tag
- when grouped prose names a PR, that same bullet must retain every
  contributor and linked-reporter credit from its generated PR record
- unqualified `#NNN` references resolve against `openclaw/openclaw`;
  cross-repository references such as `example/repo#123` remain literal
  text and must not be rewritten as local issue links
- after the GitHub release or prerelease is published, verify every matching
  release page against the same source section:
  ```bash
  node "$TOOLING_ROOT/.agents/skills/openclaw-changelog-update/scripts/verify-release-notes.mjs" \
    --base <base-tag> \
    --target <target-ref> \
    --version <YYYY.M.PATCH> \
    --release-tag v<YYYY.M.PATCH> \
    --check-github
  ```
  If the manifest audit used historical event recovery, pass the same
  `--historical-issue-event <issue>:<pr>:<event-id>` selectors separately on
  this post-publication `--check-github` invocation.
- verify each beta page with its exact beta version, captured base and target;
  verify stable and extended-stable with their own source section and range.
  Extended-stable verification also requires
  `--regular-stable-version <current-regular-stable-version>` so the canonical
  release notice is checked against its immutable regular-stable context.
  Never compare multiple beta pages against one cumulative stable section.
  A `### Release verification` tail is permitted; other body drift fails.
- `scripts/render-github-release-notes.mts` is the canonical release-body
  renderer used by candidate validation, publish, and verification. When the
  complete selected version section fits GitHub's 125,000-character limit and
  the renderer's matching 125,000-byte safety ceiling, the body must contain
  that exact section including its heading
- when the complete source section exceeds either limit, the renderer keeps the exact
  grouped editorial notes through the line before
  `### Complete contribution record`, then emits that heading with a stable
  link to the full contribution record in the tag-pinned
  `CHANGELOG/records/<version>.md` (historical monolithic tags retain their
  original `CHANGELOG.md` record link).
  Never truncate a bullet or partial record, and never hand-author a different
  compact form
- append `### Release verification` only when it fits after the canonical full
  or compact body is chosen. If it does not fit, omit the body tail and retain
  the immutable attached release evidence; never compact a fitting full
  contribution record just to preserve the optional tail
- `pnpm release:candidate` performs this deterministic render check from the
  exact target before it dispatches Full Release Validation, including when local
  generated checks are explicitly skipped
- `git diff --check`
- `pnpm changelog:check` validates the split index, records, and marked docs mirrors
- for docs/changelog-only changes, no broad tests are required
- stage the target release entry, its generated record, and changed index; commit with `git commit -m "docs(changelog): refresh YYYY.M.PATCH notes"`
- push the release branch without rebasing it onto moving `main`
- when all fixes and final notes are committed before fresh full qualification,
  record that commit as both Code SHA and Release SHA; use the same successful
  full parent/attempt and its exact publication bytes for both roles
- only when notes change after Code qualification, require
  `git diff --name-only <code-sha>..<release-sha>` to include
  `CHANGELOG/<version>.md` and only that entry, its matching record, and
  `CHANGELOG.md` before optionally using `split-changelog-release-v1`. Additions
  or modifications of the selected entry/record are allowed; renames, deletions,
  other releases, and docs source changes are not. Historical root-only receipts
  retain `changelog-only-release-v1`. The split path
  retains green Code proof and qualifies new Release SHA package bytes. Any
  other changed path requires fresh product qualification
