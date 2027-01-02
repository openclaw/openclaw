# Release preparation

Read `contributing/reference/RELEASING.md` for current public policy. For regular
releases, resolve patch versus feature lineage through the
[owner lifecycle](release-owner.md#resolve-the-release-brief) before choosing a
cut. Only a new beta feature train defaults to a fresh `origin/main` cut.
Patches retain their selected release-line base; stable feature promotion uses
the selected beta plus approved backports. Pin the resolved base SHA once and
record its CI state. Use a clean worktree and the canonical
`release/YYYY.M.PATCH` branch; reuse an existing owned branch without resetting
it. A handoff adopts the recorded cut instead of choosing another. Never absorb
unrelated dirty files.

When a new line diverges from the previous stable, check the fixes that users already have.
Carry missing patches, or explain each omission in the contribution record as
`Not carried from vYYYY.M.PATCH <#PR or full commit SHA>: reason`. Changes that
cannot be verified by origin or content are listed separately for review, not counted
as missing. At promotion use the publication observation of npm `latest`, not local tags.

The release branch is the active queue. Moving main is a workflow/provenance
source, not an invitation to add fixes. Follow
[backports and new fixes](../SKILL.md#backports-and-new-fixes): apply existing
main fixes directly, one at a time, and prefer individual main PRs for new
release fixes before backporting. For urgent release-first repairs, keep the
change bounded and track an owned forward-port after publication.

## Version and channel

`YYYY.M.PATCH` uses a sequential monthly train number, not the calendar day.
Choose beta trains from stable/beta tags only; historical alpha-only tags do
not consume a train. Continue an existing beta train with its next `beta.N` when appropriate,
otherwise increment the highest stable/beta patch and start at `beta.1`.
Prefer `-beta.N`, never new numeric-only beta suffixes.

| Track           | Branch/version                                                 | Registry selector                                                |
| --------------- | -------------------------------------------------------------- | ---------------------------------------------------------------- |
| Regular beta    | `release/YYYY.M.PATCH`, `YYYY.M.PATCH-beta.N`                  | `beta`                                                           |
| Regular stable  | `release/YYYY.M.PATCH`, `YYYY.M.PATCH`                         | `beta` by default; intentional publication/promotion to `latest` |
| Extended stable | `extended-stable/YYYY.M.33`, trailing completed month's `.33+` | `extended-stable`                                                |
| Development     | moving main                                                    | not a release                                                    |

Use the release preparation controller before manual version edits:

```bash
pnpm release:prepare -- --version YYYY.M.PATCH-beta.N --shadow
pnpm release:prepare -- --version YYYY.M.PATCH-beta.N --write
pnpm release:prepare -- --version YYYY.M.PATCH-beta.N --check
```

Shadow is nonmutating. Write aligns the owned root/macOS versions and the
version-generated metadata DAG. Android version defaults are calculated from
the root package version at build time.
The controller's manifest is bound to the exact HEAD/worktree.
Check version-bearing package, app plist/Gradle, updating-doc, and Peekaboo
project fields against their platform contract. `appcast.xml` is generated at
macOS publication, not a blanket version-bump target. For fallback correction
tags `vYYYY.M.PATCH-N`, those source version fields remain `YYYY.M.PATCH`;
macOS needs a strictly higher numeric `APP_BUILD`.

Android does not need a separate version pin. Current source has no Android
version manifest, so Gateway publication skips Android; current Android
releases use the independent Play workflow. Legacy tagged-source APK recovery
retains its existing eligibility and protected approval requirements.

## Update and pin bundled Codex (required)

Before freezing **Code SHA** on every release track, update
`extensions/codex/package.json` to the exact latest stable `@openai/codex`
version (`npm view @openai/codex dist-tags.latest`). Backport the complete main
update when available, including matching lockfile, protocol, and version pins;
run the affected Codex checks.
If already current, record the check. New versions after freeze do not reopen intake.

## Selected changes and compatibility

When backport discovery is requested or part of planning, read
[backport discovery](backport-discovery.md), freeze the baseline and main SHA,
and obtain approval for the categorized ledger before mutating the branch.
Include its selected-contract closure and CI-optimization dispositions; recheck
closure against the final candidate before freezing or starting qualification.
Other product backports stay optional and operator-selected. An unspecified
target means the newest open release branch. Extended-stable preparation additionally uses
[its backport procedure](extended-stable-backports.md).

Before branching and before final publish, inspect
`src/plugins/compat/registry.ts` and
`src/commands/doctor/shared/deprecation-compat.ts`. A deprecated record due by
the release date must be safely removed and verified, or marked
`removal-pending` with an explicit maintainer-approved blocker. Revalidate due
pending records and their upgrade conditions. Preserve doctor repairs still
needed by supported upgrades; track them until maintainers approve removal.
Recheck replacement wording against current plugin ownership/config behavior.
For records whose `warningStarts` or `removeAfter` falls within seven days of
release, include Upcoming deprecations with code, date, replacement and
`docsPath` (or `/plugins/compatibility`).

Freeze the product-complete tree, including approved versions, fixes and
complete release notes, as **Code SHA**. If the notes are final, this is also
**Release SHA**. After this point admit only confirmed
product, package/provenance, security, or publication-blocking defects; defer
adjacent improvements. Explicit operator-approved intake changes follow the
[owner lifecycle](release-owner.md#prepare-and-admit-backports) and invalidate
affected evidence. Validate that exact source and its publication bytes.

## Changelog and release notes

Use `$openclaw-changelog-update` for source-history inventory, human credit,
editorial grouping, renderer limits, and verification. Generate the complete
history manifest and notes during preparation. Before dispatching publish-purpose
qualification for a replacement Code SHA, review the changes since the audit
and refresh any stale contribution record and affected notes. Include the
reviewed backports or record why they are not noted. Do not wait for the
replacement SHA to go green: qualification checks coverage before dispatch.
A tooling-only retry with unchanged candidate source does not require a refresh.
Editorial-only changes after Code qualification can still use the
[notes-only path](regular-release.md#qualify-publication-bytes).
Beta notes use the exact
`## YYYY.M.PATCH-beta.N` section in `CHANGELOG/YYYY.M.PATCH-beta.N.md` and
matching `CHANGELOG/records/YYYY.M.PATCH-beta.N.md`. Capture npm's current
`openclaw@beta` version before publication as the delta baseline, including a
stable version when `beta` and `latest` coincide. Never choose the last GitHub
prerelease. Preserve the resolved tag in the contribution manifest and reuse
it for verification/recovery after the selector moves. Every beta gets freshly
inventoried delta prose; a new candidate refuses cumulative-only notes.
Stable notes compare with the previous published regular stable release, not a
reachable main closeout or an older ancestor tag. See the
[shipped baseline rationale](../../openclaw-changelog-update/SKILL.md#inputs)
for the v2026.11.4 → v2026.11.5 omission. Capture npm latest before
publication (or provide the already captured tag for recovery); divergent tags
retain their identity while the inventory removes proven shipped backports.
Missing historical metadata is reported conservatively, never inferred from
closeout ancestry. Extended-stable uses its own line's previous published tag.
Stable notes remain cumulative in `CHANGELOG/YYYY.M.PATCH.md`, with their own
record. `CHANGELOG.md` is the generated index.
Use the shared resolver and writer documented in the changelog skill. Canonical PR
provenance follows current `origin/main`; retain a release-branch PR only while
its change has not been forward-ported. Do not change root README as routine
release prep or prefill a future changelog section.

Once the notes are grouped, check the pages in `docs/` that describe each entry
in Highlights, Changes and Fixes, because the package ships them and agents read
them first. Use the history manifest to trace an entry to its source. Route a
correction through [backports and new fixes](../SKILL.md#backports-and-new-fixes),
then refresh the contribution record. In the `Bundled docs` row of the
[handoff record](release-handoff-template.md), record the pages checked, the
pages updated, and each open gap with its owner. After the Code SHA freeze, a gap
stays recorded unless the operator
[reopens intake](release-owner.md#prepare-and-admit-backports) for its
correction. A gap alone does not hold the release.

Before freezing Code SHA, verify and stamp the state and agent schema-history
tables alongside the changelog:

```bash
node scripts/release-schema-history.mjs YYYY.M.PATCH-beta.N
```

Use the exact approved version (stable cuts omit `-beta.N`). This stamps only
`Unreleased` schema rows in `docs/reference/database-schemas/{state,agent}-schema-history.md`;
existing release attributions and migration notes are preserved. Commit both
histories with the version and release notes before qualification, not as a
later changelog-only delta.

Before stamping, manually audit every `Unreleased` row against complete Git
history and release tags. A shallow checkout or missing tags cannot establish
that a row is unpublished. Find the bump with `git log -p -S
'OPENCLAW_STATE_SCHEMA_VERSION = N;' -- src/state` (use
`OPENCLAW_AGENT_SCHEMA_VERSION` for agents), following earlier constant owners
when needed. For the introducing commit, use `git tag --contains <sha> --sort=v:refname`
and select the first tag matching `^v[0-9]{4}\.[0-9]+\.[0-9]+$`.
If one exists, record that exact stable tag instead of the new cut; otherwise
record the earliest containing beta, or leave `Unreleased` for the stamping
step when neither exists. Inspect the tagged constant too: a release can
contain several development-only bumps and publish the highest version.
At stable promotion, audit beta-only cells the same way and replace them with
their first containing stable tag (or this approved stable cut if it is first).
Keep any earlier-beta provenance in the migration notes where useful.
This is a release checklist check, not a CI ancestry check: ordinary shallow
CI checkouts do not carry the complete release history needed to prove it.

When final notes were already included in the qualified Code SHA, retain that
same commit as Release SHA. If notes change afterward, commit only the release
changelog and optionally reuse Code evidence: the complete Code-to-Release
diff must include the selected release entry and only that entry, its matching
record, and root index, without renames or deletions. This records
`split-changelog-release-v1`, with fresh qualification of the changed package
bytes. Any other delta reenters product validation. Use the canonical
release-note renderer and verifier before
publication and closeout. The publish workflow owns GitHub page finalization
only after postpublish evidence succeeds.

## Correction release artifacts

Validate the frozen SHA with `--target-ref release/YYYY.M.PATCH-N` before tagging,
or the exact `vYYYY.M.PATCH-N` context afterward (`target_context_ref` in the
workflow). Artifacts must be prepared for that correction tag. Base-package
and Android APK reuse is allowed only when the correction and base tags resolve
to the same source commit; retain the APK's verification and add a record tying
it to the correction tag. Different-source corrections need their own package
validation and a higher Android `versionCode`. A base-tag validation run alone
does not authorize correction-tag publication.
