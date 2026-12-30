# Regular beta and stable release

## Orchestrated stable release

This section describes the executable stable-release controller, not the
[cross-release manager role](release-manager.md). The release owner selects its
approved cut and authority through the [owner lifecycle](release-owner.md).
For a new controller state on a patch or promotion branch, pass
`--cut-sha <selected-sha>` and `--confirm-cut-sha <selected-sha>` for that branch's
approved cut, not moving `main`. Confirmation alone does not select the cut.
On resume, preserve the state's recorded cut.

Stable policy (Peter, 2026-09-28): the GitHub release becomes public and Latest
as soon as core npm is verified. It never waits for ClawHub, Docker, or native
apps. The orchestrator does this in `flip-github`; the manual direct publisher
passes `finalize_release_before_docker=true`. Prepared publication likewise never
waits for ClawHub downloads before activation.

`pnpm release:stable YYYY.M.PATCH` runs strict stable qualification and publication as one resumable state
machine with the phases `cut → validate → publish → flip-github → sync-beta →
closeout → macos`. State lives in `.artifacts/release-YYYY.M.PATCH/state.json`;
rerunning the command continues from the first incomplete phase, `--from <phase>`
restarts from that phase, `--status` prints the table, and `--dry-run` prints
every command it would run without executing anything. The operator answers
exactly two prompts: confirm the cut SHA (`--confirm-cut-sha <sha>` when there
is no terminal) and approve publication (`--approve-publication`). Every refusal
prints `Next:` with the exact commands to run before resuming.

Each phase runs the existing helpers, in the order the manual fallback below
describes: `cut` creates `release/YYYY.M.PATCH` at the confirmed SHA and refuses
until version, changelog, and contribution record are on the branch tip;
`validate` tags `release-publish/<sha12>-<epoch>` once at independent P,
dispatches `pnpm ci:full-release` with `release_profile=stable` and
`run_release_soak=true` (matching nightly evidence is reused by the helper),
uses Q=C with separate admission P arguments, retains the exact validation
request, and stops on a failed parent for
diagnosis and operator recovery; `publish` runs
`pnpm release:candidate`, pushes the final tag, starts the macOS validate and
preflight lanes from the tag, dispatches `OpenClaw Release Publish` once with
ClawHub detached from the core path, approves the parent's `npm-release` gate, and
completes when `openclaw@YYYY.M.PATCH` is visible on npm; it never approves or
cancels a child run (the API cannot prove which parent dispatched one), so
when those capabilities are absent it prints the exact child-approval and
stale-child sweep commands for the operator instead; `flip-github` un-drafts the release and marks it latest; `sync-beta` advances the
beta dist-tag to the already-published stable version;
`closeout` waits for the publish parent, applies the
[stable main closeout](stable-main-closeout.md) version and changelog contract,
and dispatches the closeout run unless the release already carries its manifest
and checksum assets; `macos` then completes the independent preflight, publication,
and appcast checks without blocking that main closeout.

The orchestrator probes three capabilities and otherwise falls back to today's
manual commands: a publish parent at the tooling SHA that runs the dist-tag
sync itself (`sync-beta` verifies for 20 minutes before dispatching the sync),
a parent that sweeps its predecessors' stale children (`sweep_superseded_children`;
otherwise the sweep commands are printed before dispatch), and npm children
that publish in `npm-publish` behind the parent approval receipt
(`environment: npm-publish` in `openclaw-npm-release.yml` at the tooling SHA;
otherwise child approval commands are printed). Runs dispatched on `main` are reconciled by
workflow path, ref, the operator's own login, and a ten-minute window; two
matches refuse instead of guessing.
Pass `--plugin-sdk-api-acknowledgement` when the candidate reports SDK API
changes, and `--from macos --macos-preflight-run-id <id>` /
`--macos-validate-run-id <id>` after a manual notarization resume. A state
directory is bound to one cut and one tooling SHA; selecting another needs a
fresh `--state-dir`, which the refusal prints.

`flip-github` activates GitHub directly, before Docker; the publisher's later
finalizer verifies the already-public release. It does not prove that Docker
passed, so the parent must still succeed before closeout. The orchestrator can
only adopt a Full Release Validation that its own `validate` phase dispatched;
after an externally dispatched parent, use the manual flow.

## Freeze and validate code

Read [preparation](preparation.md) before branch or version changes. Record the
approved version, cut SHA, release branch and product-complete Code SHA,
including final notes when ready. Use [validation](validation.md) to select
phase-specific gates and `$release-openclaw-ci` for dispatch/recovery.

Use one release cut named
exactly `release/YYYY.M.PATCH` (no `-cutN` or staging suffixes), version
alignment plus changelog and contribution record in one commit so Code SHA =
Release SHA, Q=C by default, independently pinned P, and one validation parent.
Record the cut time; aim to seal validation in approximately 20 minutes and
publish within an hour, with actual timing recorded separately. Backports are
merged `main` PRs cherry-picked before dispatch (pure-data model/catalog
additions and bundled-runtime bumps require the approved selection scope);
after dispatch admit only a fix for a required-lane defect unless the operator
explicitly reopens intake through the
[owner lifecycle](release-owner.md#prepare-and-admit-backports).
A second cut (re-basing the candidate on newer
`main`) requires the approval specified in the parent skill's
[release authority rules](../SKILL.md#shared-release-boundaries); otherwise cherry-pick
merged `main` commits only for a confirmed release blocker and name each one in
the handoff record.

After the final backport or release commit and before every release-branch push
that can feed validation, run the integrated exact-HEAD gate:

```bash
pnpm release:push
```

This wrapper refreshes and pins `origin/main` and release tags, fetching complete
history first when the checkout is shallow so the audit can resolve its merge base. It requires a clean canonical
`release/YYYY.M.PATCH` worktree, captures `HEAD`, verifies that it fast-forwards
the remote release branch, and runs only a short `git diff --check` plus the
dependency-free release-changelog layout check. It pushes that captured SHA
only if the source branch, worktree, and HEAD remain unchanged. The first push
compares against the newest stable release tag published on `origin` between the main audit merge base
and the candidate, falling back to the audit merge base if none exists. Later
pushes compare against the refreshed canonical release head. Already-shipped
patch-file bytes are not new whitespace errors; changed whitespace and conflict
markers still fail the same check. Do not use a
separate `git push`: exact-SHA verification and push stay one operation. A
failed preflight, concurrent commit, or non-fast-forward remote update blocks
the push and FRV dispatch. Record the pushed SHA and comparison base in the
handoff; do not substitute `release:prepush` or an earlier branch state.

PR CI and Full Release Validation own formatting, lint, type checking, Knip,
and test coverage. Do not run those broad gates locally before a release push
or delay FRV for them. Use focused local checks only to diagnose a concrete
remote failure, then push the repaired exact SHA and start remote validation
immediately.

Then run deterministic source preflight and validate the same exact Code SHA:

```bash
PUBLICATION_SELECTION='{"route":"normal","npmDistTag":"beta","publishOpenclawNpm":true,"pluginPublishScope":"all-publishable","plugins":[]}'
node scripts/full-release-validation-at-sha.mjs \
  --sha <code-sha> --target-ref release/YYYY.M.PATCH \
  --admission-workflow-sha <publisher-sha> --admission-workflow-ref main \
  -f validation_purpose=publish -f publication_selection_json="$PUBLICATION_SELECTION" \
  -f release_profile=stable -f run_release_soak=true
```

This example qualifies a final version for beta-first publication. Select
`npmDistTag=latest` for approved direct stable publication, or `route=prepared`
for the prepared button. A beta prerelease uses the beta profile and soak policy.
Keep that intended selection on later notes-only parents. This admits committed
publication source, not registry eligibility or publication authority.
Publish-purpose dispatches check the selected notes and contribution record at
the exact Code SHA and refuse a stale audit before dispatch. If validation needs
a product fix, review the new range and refresh the record before qualifying the
replacement SHA. A record target lost to a squash merge also needs a corrected
record and a new candidate SHA.

Record C/Q and independently trusted P. The helper defaults Q=C; on its
candidate route, `--workflow-sha <Q>` may select a reviewed exact Q
without changing C. P performs lightweight admission before this same helper
creates the exact Q transport and dispatches FRV. Missing Q contracts need a
deliberate Q repair or candidate backport; never borrow moving-main requirements.
Changing Q requires a new request/admission and successful parent; follow
[qualification-tooling recovery](../../../../contributing/reference/full-release-validation/dispatch.md#recover-qualification-tooling-without-changing-the-candidate).
Beta-publish uses
`release_profile=beta`, `run_release_soak=false` (`npm-beta-v1` for a qualifying
canonical beta target). Stable-publish requires `release_profile=stable` or
`full`, soak, and blocking performance. Beta-profile evidence cannot qualify
stable. FRV must conclude success under its pinned
[release-tooling policy](../../../../contributing/reference/full-release-validation/evidence.md#release-tooling-waivers).
See [shared release boundaries](../SKILL.md#shared-release-boundaries),
[validation](validation.md), and
[publication recovery](publication-recovery.md). Diagnose
failures and use the controller's bounded retry for affected required proof.
Continue eligible parents to seal; a parent that produced its own sealed
candidate artifacts requires a new parent with verified successful evidence
reuse. Classify each selected test failure as a real blocker or a flake before
rerunning, per the shared release boundaries. An untouched test or passing
replay alone does not prove a flake or a fix. A confirmed product
defect that a required lane blocks on creates a new Code SHA: the
update/install path (previous stable updates to the candidate, install smoke,
pack budget, worker bundle), the bytes to publish, or another required gate
proven by diagnosis. A diagnosed infrastructure flake or a publish-tooling re-tag never does. A qualification-only harness repair can preserve C and admit a new reviewed Q. Independent P-only
tooling, credentials, infrastructure, or monitor failures keep C/Q and recover
the failed surface without relabeling original evidence. Use [publication recovery](publication-recovery.md) for
classification. Keep PR CI and supporting workflows running while the parent
runs. Use the [release CI recovery guidance](../../release-openclaw-ci/SKILL.md#deferred-ci-recovery)
only for runs already deferred by historical workflows.

An early `OpenClaw Performance` run is optional beta confidence:
`target_ref=<code-sha>`, `profile=release`, `repeat=3`, deep profiling/live OpenAI
off, `fail_on_regression=false`. It may overlap validation. Stable/full
qualification requires blocking performance; every selected performance child
must succeed. Compare available agent-turn/resource, Gateway startup
ready/listen/RSS/CPU and CLI startup metrics against earlier releases. Record
regressions and resolve blocking failures before publication or closeout.

## Qualify publication bytes

If Code SHA already contains fully final notes, use the same successful fresh
Full Release Validation parent and attempt for Code and Release qualification.
Its exact npm/OCI descriptors must belong to that SHA and satisfy the selected
release profile's required gates. No second commit or validation run is needed
solely to name a Release SHA.

If editorial notes change after Code qualification without a product change, use
`$openclaw-changelog-update` with current main for the canonical PR history and
commit the selected
`CHANGELOG/YYYY.M.PATCH.md`, with any matching record and root index updates.
The complete Code-to-Release delta must include that entry and only those
paths, without renames or deletions, to optionally use
`split-changelog-release-v1`. Historical root-only receipts retain
`changelog-only-release-v1`. The split path requires green Code product evidence
and fresh Release SHA npm qualification/Docker preparation; it does not reuse
the earlier package bytes. Any other source change requires fresh product
qualification.

Before signing a final tag manually, run
`node scripts/check-release-notes-range.mts <tag> <release-sha> openclaw/openclaw`
against the exact qualified Release SHA. `pnpm release:stable` runs this check
before creating its signed tag. Preflight and the publisher still check regular
stable release notes before publication. Tests, test fixtures, ordinary
JavaScript or TypeScript comments, selected notes and verified version stamps
need no notes refresh. The audit may name the parent of a notes-only or
record-only commit. Review the listed changes and refresh the audit or explain
an individual omission in the selected contribution record:
`Not noted for vYYYY.M.PATCH <full commit SHA>: reason`. To acknowledge the whole
list, copy the `Not noted for ... set-...: <reason>` line printed by the checker
and supply the reason. The checker still prints every listed change. A different
set needs a new decision. Neither form waives product qualification.

For either path, final SDK reports cover both
beta and latest; publication selects the appropriate one. Run release-note,
package/install/update acceptance against these exact prepared bytes.

Review the Plugin SDK API diff. If it reports changes, record its reviewed
8-character acknowledgement digest; otherwise omit the acknowledgement.
Confirm the core npm version is unpublished. A plugin whose `YYYY.M.PATCH`
already exists on npm from an earlier slip is skipped by the publish plan when
its delta is release metadata only; record the skip, it is not a blocker. A
prepare-only request does not
authorize pushing publication tags: use an existing matching protected tooling
ref where available, otherwise report that qualification still needs one.
With publication/tag-push authority, pass `--workflow-sha <tooling-sha>` to
`pnpm release:candidate --` or `pnpm release:publish-preflight --` to reuse or
mint the protected lightweight `release-publish/<tooling-sha12>-<epoch>` tag
through the git refs API, verify it, and print the dispatch with `--ref <tag>`.
The checklist requires `--workflow-sha` or `--publish-workflow-ref`. Without
either, it stops before a fresh FRV dispatch and names every missing flag in one
exact rerun command. Review the SDK diff before supplying the digest; fresh
launches check it against the selected predecessor even when supplied. Retained
requests reconcile first. The immutable hosted evidence remains authoritative.
Manual tag creation remains the fallback. The push may print a
`Cannot create ref due to creations being restricted` ruleset warning while the
tag still exists: verify with `gh api repos/openclaw/openclaw/git/ref/tags/<tag>`
and, only if missing, create it with
`gh api -X POST repos/openclaw/openclaw/git/refs -f ref=refs/tags/<tag> -f sha=<tooling-sha>`.
Run the candidate from a clean tracked worktree whose HEAD is the Release SHA,
with its frozen dependencies installed. The helper creates and relaunches trusted
Tooling SHA code itself; starting in the tooling checkout fails the target HEAD check.

Stable/full still default to local Parallels smoke. Before dispatching or waiting
for FRV, the checklist checks that the host has registered Parallels guests,
a detectable shared network address, and the smoke provider credential.
Use a configured host or, with explicit authorization to omit the local smoke,
pass `--skip-parallels`. This does not waive required hosted validation.

Then consume existing validation against the untagged Release SHA:

```bash
git worktree add --detach /private/tmp/openclaw-candidate-<version> <release-sha>
cd /private/tmp/openclaw-candidate-<version> && pnpm install --frozen-lockfile
pnpm release:candidate -- \
  --tag <tag> \
  --target-sha <release-sha> \
  --npm-dist-tag <beta-or-latest> \
  --release-profile <beta-stable-or-full> \
  --publication-route <normal-or-prepared> \
  --full-release-run <release-sha-validation-run-id> \
  --workflow-sha <tooling-sha> \
  --plugin-sdk-api-acknowledgement <reviewed-8-character-digest> \
  --skip-dispatch
```

If `pnpm` stalls on the global store lock, check for another agent running
`pnpm store prune` (`pgrep -fl 'pnpm.*store.*prune'`). With dependencies already
installed, bypass the pnpm launcher using `node --import ./scripts/tsx.mjs scripts/release-candidate-checklist.mts ...`
or `node --import ./scripts/tsx.mjs scripts/release-publish-preflight.mts ...`
with the same helper arguments. A dependency install still needs the lock.

Match channel, route, and profile to the frozen validation selection. The
channel and route default to `beta` and `normal`; final versions require
stable/full evidence with soak and blocking performance, even on the beta channel.
`--workflow-sha` pins both the helper checkout and publication tag to the recorded
P SHA, not Q. Fresh checklist dispatch delegates to the canonical SHA-pinned
helper and retains `frv-request.json`; it never dispatches FRV directly. An existing
request reconciles its original inputs, and historical separate npm preflight
run IDs remain supported. Only the canonical helper's explicit `--resume-request`
may continue a candidate request before Q ref mutation/dispatch. Alternatively, `--publish-workflow-ref` selects an existing
publication tag while the same-checkout bootstrap fetches the workflow branch
tip; verify that the executing helper's Tooling SHA matches that tag, without
moving it or silently changing qualification identity.

Omit `--plugin-sdk-api-acknowledgement` when no API change exists. The helper
completes package/install proof and prints the selected route's next command; do not dispatch
another equivalent validation. Its `npm-beta-v1` Telegram package result is
`deferred-postpublish`, never passed. Stable `npm-stable-v1` and admitted stable/full
coverage reuse authenticated mock-provider package Telegram proof for the exact
FRV-qualified tarball. Separately packed historical
tarballs and explicit live-provider checks require supplemental Telegram proof
from the retained, verified `release-ci/*` ref at admitted Q with `harness_ref` pinned
to Q and package source pinned to C; missing or moved transport refs require newly bound candidate evidence,
never main's harness. Keep supplemental run IDs in candidate evidence; do not
forward them as the publisher's optional postpublish diagnostic input.
Stable Parallels runs use admitted Q's harness and dependency graph (an isolated
checkout when Q differs from C) against the exact C tarballs;
beta still defers Parallels unless explicitly selected. Use `--run-parallels`
only on explicit operator direction. Optional
`--windows-node-tag <exact-source-tag>` records its approved installer digest
map; stable candidates do not require Windows asset publication. Stable
candidates require stable/full evidence with soak and blocking performance.
The embedded preflight enforces these requirements; no publication waiver can
bypass them.

Planning flags can change while saved checklist state is still `validated` with
no run IDs and no retained `frv-request.json`. The P tooling pin is not part of
that identity: a repaired P resumes the same `--output-dir` at any phase, keeps
bound FRV/npm runs, and gets its own publication tag; the helper reuses a saved
tag only for the same P SHA. Once qualification is bound, keep the original
flags and request; do not delete dispatch state to force a retry. The default
output directory includes the resolved candidate SHA, so changing C starts a
separate state namespace automatically while another launch for the same C
resumes its retained state. Supply `--output-dir` only to resume a legacy or
explicitly named request, or to start another deliberate request for the same C.
If FRV was admitted without Windows, omit `--windows-node-tag` when consuming it
and attach Windows afterward with `windows-node-release.yml`, or obtain new FRV
evidence with Windows selected. A fresh checklist launch already admits the
selected Windows tag and installer digests through FRV.

For a prepare-only request, stop with the candidate, evidence, limitations, and
printed next command. Do not create/push the final tag or publish/announce.
With publication authority and candidate success, create and push the signed
final tag at Release SHA. Leave GitHub Release creation/finalization to the
publish workflow. At this point start the selected macOS handoff, release-ops
validation, and notarization preflight through [platform publication](platform-publication.md)
while npm/plugin publication proceeds. These preparation lanes do not need a
published GitHub page; asset promotion waits for its required release state.
Keep their exact run/attempt identities in the handoff's publication rows.

## Prepared publication

For a complete regular beta or stable release, use `OpenClaw Release Prepare`
before publication and `OpenClaw Release Button` when ready to publish. Both run
from the same frozen `release-publish/<sha12>-<id>` tooling tag. The existing
release tag, exact Full Release Validation attempt with sealed core and plugin
npm artifacts,
reviewed SDK evidence, and any explicitly selected Windows source evidence
must already be available. The publisher consumes sealed acknowledgement defaults;
the candidate helper retains its explicit SDK acknowledgement argument. This does not create a version or release tag.

Run `pnpm release:candidate` with `--publish-workflow-ref` set to that protected
tag. Its evidence bundle and terminal output include a **prepare once** command
for complete regular releases. After creating the frozen release tag, run that
command. It adopts the plugin npm artifact qualified by Full Release Validation,
dispatches the ClawHub preflight, and seals both immutable descriptors into a
readiness receipt only after every package can be downloaded and verified.
Preparation does not rebuild plugin npm tarballs, publish packages, or change
public selectors.

ClawHub packages needing publication or adoption must have the normal
trusted-publisher binding. Use the existing ClawHub owner workflow to finish
bootstrap or publisher repair first; the button rechecks this prerequisite before
starting a plugin writer. Pending and failed publications stay out of writer and
repair rosters, including staged package shells hidden by public metadata. Their
publication state and operator recovery instructions remain visible in the release
plan summary; final public verification still requires published downloads.

When preparation succeeds, copy its summary's `prepared_artifact` JSON into
**OpenClaw Release Button**, selecting the same protected tooling tag. This is
the only input needed for a new publication: the receipt contains the release tag,
channel, validation references, complete package inventories, and exact artifact
IDs, digests, producer runs and attempts. The button invokes the existing
protected publisher; existing environment approvals and registry authority
checks remain in force. The receipt seals plugin readiness; the existing parent
revalidates the core npm, Full Release Validation, and Windows evidence before
dispatching publication.

Each publication lane verifies its own complete prepared package set before
starting its writers; ClawHub checks do not hold the npm lane. Plugin jobs restore
and upload those exact bytes; they do not install source dependencies, rebuild,
or repack them. Packages that
are already present must match the prepared integrity and canonical public
tarball before they can be adopted. Core npm and Docker retain their existing
prepared-artifact and release-evidence checks. Selected npm plugins must publish
successfully before core npm. ClawHub starts at its existing dispatch point and
runs independently thereafter, including authorization and public-download
verification. The outer button waits for the core publication requirements,
not ClawHub, before making the GitHub draft release visible. Record ClawHub
completion or failure separately and recover it without repeating core publication.

Optional stable Windows promotion starts after that outer activation, using the
same sealed source tag, installer digests, and protected tooling. The ordinary
unprepared publisher retains its own post-finalization Windows job; the two
routes do not both dispatch. Missing Windows selection skips promotion, an
incomplete selection fails visibly, and beta never dispatches it. Windows
failure does not undo npm or GitHub publication. Inspect the attempt-bound
Windows dispatch artifact and linked child before an explicit manual retry;
neither publisher waits for native completion.

This button covers core and plugin npm, ClawHub, the existing Docker/Windows
contracts, and GitHub release visibility. It does **not** claim that independent
macOS signing/feed promotion, Android completion, app-store submission, or
website publication is ready. Those owners retain their existing release steps.
Selected-plugin repairs and historical releases without a readiness receipt
continue to use their existing owner workflows. Extended-stable uses
the shared direct publisher with its dedicated track inputs, not this button.

## Publish and verify

Read [publication authentication and recovery](publication-recovery.md) and
keep the admitted publication route. For `prepared`, run the candidate's
printed `openclaw-release-prepare.yml` command after the frozen release tag
exists. Once preparation succeeds, pass its summary's `prepared_artifact` JSON
to `openclaw-release-promote.yml` at the same protected Tooling tag. Follow
[publication recovery](publication-recovery.md)
and its readiness receipt; do not also dispatch the normal publisher.

For `normal`, dispatch `.github/workflows/openclaw-release-publish.yml` using the candidate
helper's protected `release-publish/<tooling-sha12>-<epoch>` ref. Pass matching
`npm_dist_tag`, `preflight_run_id`, `full_release_validation_run_id` and its
exact successful `full_release_validation_run_attempt`. For an FRV-qualified
candidate, both run-ID inputs are the **FRV parent run ID**, not its
`artifact:npm` child; use the exact successful FRV parent attempt. The sealed
manifest supplies SDK evidence and npm decisions;
explicit publisher inputs override them. The candidate helper retains its
explicit SDK acknowledgement when needed. Optional Windows source tag and
candidate-approved digests are supplied together or both omitted.

Approve the parent's `npm-release` gate as soon as it is pending, then wait for successful selected
plugin npm publication, then core npm, npm postpublish
verification, Docker publication, dependency/release evidence, and GitHub
finalization. ClawHub starts at its existing dispatch point in a separate lane;
its planning, dispatch, authorization, publication, verification, or recovery
must never delay or fail the core path or release closeout PR. Reuse successful
immutable child artifacts on recovery; never rebuild or republish successful
versions. Each lane's own parent approval receipt lets its children skip their
human gates; the detached ClawHub lane never reuses the core parent's receipt.
Find that run in the core summary or `clawhub-detached-dispatch-<run>-<attempt>`
artifact, then approve and monitor its own gate independently. Core publication
never waits for ClawHub.
The npm children publish in `npm-publish` from the same protected tooling tag
and require the parent attempt to remain live. Direct human npm recovery still
requires its own `npm-release` approval. ClawHub children must never be approved
by hand; follow `$release-openclaw-ci` (Publish children). Children run on hosted
`ubuntu-latest`; if that pool is saturated, let jobs queue normally without
cancelling PR CI. Blacksmith testbox runs use a separate pool.

After the core child logs `+ openclaw@<version>`, verify public availability with
`npm view openclaw versions --json --prefer-online`; the log alone does not
prove availability. The parent's
`Complete publish workflows` step polls the registry document for the version
under the target dist-tag (bounded 10 minutes), then dispatches the
`sync_beta_to_stable` ledger sync through a release-ledger app token and waits
up to 50 minutes (`RELEASE_NPM_DIST_TAG_SYNC_TIMEOUT_SECONDS`) before verification.
Status changes and five-minute heartbeats identify the run. A still-running sync
fails explicitly without judging the beta floor; inspect that run before resuming.
If its summary reports the token unavailable,
dispatch the sync by hand before the verify runs. For manual work, poll the
registry yourself before the sync or verification. Run postpublish
verification from a checkout of the Release SHA (a newer tooling checkout
reports main-only bundled plugin files as missing):

```bash
node --import tsx scripts/openclaw-npm-postpublish-verify.ts <version>
```

Without `OPENCLAW_NPM_EXPECTED_WORKFLOW_REF`/`_SHA`, the verifier derives the
publish tooling from the attested `release-publish/*` tag and accepts it only
when GitHub still has that exact lightweight tag at the attested commit and the
commit is reachable from `main` (requires `gh` auth). Set both variables only to
pin an explicit identity; a partial override is rejected.

If `Complete publish workflows` fails after core publication, inspect the
original child and registry evidence before recovery. Core and every published
official plugin require **beta at or above latest**, not equality. Repair stale
floors through [registry selectors](publication-recovery.md#registry-selectors),
preserving newer beta versions. Resume incomplete stages through the selected
route; never republish successful immutable versions.

Stable direct publication passes `finalize_release_before_docker=true` (the
standing policy above); ClawHub remains independent. The candidate and
publish-preflight commands emit the early-finalization input for final versions
on `latest`. Approve the activation
gate (`Approve GitHub release before Docker`, `npm-release`) as soon as the
`publish` job succeeds; that job has already verified core npm. Activation
keeps the Linux updater carry, and Docker is still required for parent success.
Without the input, the publisher finalizes after Docker. Neither direct nor
prepared publication waits for public ClawHub downloads before activation. Do
not make a release public while npm verification is failing; that bypasses a
gate. Early activation does not waive stable validation.

Native applications use [platform publication](platform-publication.md) as
independent tasks; beta runs them only if requested. Their approval, build,
signing or promotion does not delay npm/GitHub finalization. Recover an app
failure without republishing npm.

## Confidence and promotion

Run [postpublish confidence](validation.md#postpublish-confidence) against the
exact published package. For a beta-to-latest promotion, retain available
deferred-lane results, including published-package Telegram, while enforcing
the shared required publication proofs. The exact FRV must succeed, with any
tooling-policy waivers already recorded there. Run safe
independent rosters concurrently while controlling local Docker/VM load.
Classify failures before admitting a fix to the next beta; do not scan moving
main or automatically rerun all groups. An operator's beta-attempt cap counts
approved product attempts, not infrastructure failures.

Campaign generation belongs to `$openclaw-release-validation` and is not a
publish blocker. Requested Discord announcements use
`$release-openclaw-announcement`; requested X posts use `$release-tweets`.
Existing explicit posting authorization is required. Beta-only requests end
after verification, any requested announcement, and the
[retrospective](retrospective.md) PR.

For a prerelease-to-final version change, use
[stable-qualified beta to final](../../../../contributing/reference/full-release-validation/evidence.md#stable-qualified-beta-to-final):
a successful stable-profile beta FRV may supply product checks for its version-only
final descendant. Admit a new final FRV with matching inputs and evidence reuse;
prepare and qualify final publication artifacts afresh. Do not publish a final
version to beta merely to make the later selector operation possible. Beta-profile
FRV remains ineligible, and publication still requires the successful final parent.

Stable publication and any dist-tag promotion to `latest` require exact
stable/full validation with soak, blocking performance, and successful selected
blocking lanes. Matching beta-profile evidence never qualifies stable. Run published npm
verification, Docker install/update, and selected platform checks against the
qualified stable candidate. Promote beta to latest through the restricted dist-tag workflow in
[publication recovery](publication-recovery.md#registry-selectors). After either
publishing or promoting to latest, immediately repair the beta floor through
that owner and verify each selector readback; preserve any newer beta.

Complete [stable main closeout](stable-main-closeout.md) once version,
changelog, npm and Docker evidence are ready. Do not wait for ClawHub to open
or complete the closeout or retrospective PR; record its owner, run/attempt,
current status, and follow-up. Record pending apps and monitor
them independently; verify each platform's assets/updater before announcing it
complete.
