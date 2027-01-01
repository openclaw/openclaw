# Stable main closeout

This gate starts only after stable publication. It is a narrow shipped-state
closeout, not permission to heal broader `main`. Stable publication is not
complete until `main` carries the actual shipped release state and the handoff
records the exact merged closeout commit. Publication from the release branch
and closeout on `main` are separate state transitions; never imply that
publishing stable also advanced `main`.

Closeout requires the original successful stable/full FRV with soak and blocking
performance, including any recorded [release-tooling policy](../../../../contributing/reference/full-release-validation/evidence.md#release-tooling-waivers)
decisions. Closeout reuses the successful publisher's waiver verdict for that
manifest; it does not re-evaluate the grants under later tooling. An original
published receipt-recovery aggregate is also eligible: closeout
authenticates it through the shared release evidence owner, including the original
qualification receipts, successful recovery seal, and current operator authority.
The recovery run/attempt and published manifest remain unchanged; a matching
display name alone never qualifies recovery. Closeout cannot grant a waiver to a failed FRV. Historical candidate-side
skip-waiver receipt replay and repair remain unsupported. Completion requires both the closeout manifest and its matching checksum. If only the checksum is missing,
replay an eligible strict-evidence closeout to regenerate identical bytes; do not manufacture
new evidence. Invalid or mismatched required assets remain blocking. ClawHub
publication and verification are independent: do not wait for them to open or
complete the main closeout or retrospective PR. Record pending or failed
ClawHub work and its owner/run/attempt as a separate follow-up.

1. Start from fresh latest `main`. Use a same-repository PR targeting `main`,
   with branch `release/<version>-main-closeout` and exact title
   `chore(release): close out <version> on main`. `<version>` is the published
   stable `YYYY.M.PATCH` (or `YYYY.M.PATCH-N` correction), without the `v` prefix.
   [Audit `release/YYYY.M.PATCH` against it](#audit-without-per-commit-fetches) and
   forward-port real fixes that are absent from `main`. Do not blindly merge
   release-only compatibility, test, or validation adapters into newer `main`.
2. Normally set `main` to the shipped stable version, not a speculative next
   train. For late closeout, do not downgrade an already-started later stable
   train; retain the validator's exact shipped-note and version checks. Run
   `pnpm release:prep` after any root version change, then
   `pnpm deps:npm-lock:check`. Record the shipped tarball in
   `scripts/lib/update-compat-inventory.json` so first-hop update lanes cover
   it, following [older updater checks](validation.md#older-updater-checks)
   (integrity-verified download, `pnpm update:compat:gen`). Expect recorder or
   bridge-writer failures when the release added post-swap updater imports or a
   nested bundle directory. Reproduce them with `pnpm build` before pushing.
3. Resolve the shipped section through `scripts/lib/release-changelog.mjs`
   so historical tags and current split artifacts use the same reader. Make
   `CHANGELOG/YYYY.M.PATCH.md` and its matching contribution record on `main`
   match the notes shipped from the tagged release, and refresh the root index.
   For the already-shipped `v2026.12.2` recovery (#211596 and #211650), use the
   actual published notes, not the stale notes in the immutable tag. If `main` already has
   an approved docs mirror, preserve that prose and verify its frozen record
   matches the shipped accounting; do not replace it with initial notes.
   Include the stable `appcast.xml` update when the mac
   release published one. `scripts/pr prepare-run` permits this closeout without
   an override when `v<version>` exists on origin and the changelog diff only adds
   or replaces that version's artifacts (or finalizes the existing unreleased
   entry); leave other release entries and records unchanged and keep the
   generated index consistent.
   `OPENCLAW_ALLOW_ROOT_CHANGELOG_PR=1` remains an explicit override
   for release automation outside this convention.
   Refresh hosted full-release costs from the exact completed normal-CI child in
   the verified validation evidence:
   `node --import ./scripts/tsx.mjs scripts/ci-shard-timings-refresh.mts --run <ci-child-run-id>`.
   Check coverage first with `--dry-run`. If no eligible shard jobs remain,
   record the exclusions and defer the refresh with the existing file unchanged.
   Otherwise rerun without `--dry-run`, review and commit `config/ci-test-timings.json`.
   Successful hosted jobs from failed children remain usable timing samples.
   Keep measured values generator-owned; never adjust them by hand. Native job
   walls include setup; full-release planning targets 12 minutes per measured
   shard to leave headroom for the 20-minute objective.
4. Do not add `YYYY.M.PATCH+1`, a beta version, or an empty future changelog
   section to `main` until the operator explicitly starts that release train.
5. Run `pnpm release:generated:check`, `pnpm deps:npm-lock:check`, and
   `OPENCLAW_TESTBOX=1 pnpm check:changed`. Push, resolve the closeout PR's exact
   merged commit as `mainCloseoutSha`, fetch `origin/main` once, and require
   `git merge-base --is-ancestor "$mainCloseoutSha" origin/main` to succeed. Do
   not require equality with the branch tip or wait for a quiet `main`; later
   commits are expected and do not invalidate the merged closeout commit. Read
   the changelog and `package.json` from `mainCloseoutSha` itself; require the
   exact shipped notes and the validator-accepted shipped-or-later stable
   version, then record that version as `mainCloseoutVersion`. Use
   `mainCloseoutSha`, not the moving branch name or tip, for the release's
   main-source handoff. A deployment that intentionally wants newer `main`
   resolves the branch once to `deploymentSha`, then binds its version checks,
   configured-plugin checks, build, and launch to that same commit. It never
   expects `origin/main` to remain equal to either recorded SHA and never
   resamples merely because the branch advanced. Do not call the stable release
   done until the exact closeout SHA and version are recorded.
6. Keep repository variables `RELEASE_ROLLBACK_DRILL_ID` and
   `RELEASE_ROLLBACK_DRILL_DATE` current after each private rollback drill.
   `openclaw-stable-main-closeout.yml` starts from the `main` push carrying the
   accepted stable version and shipped changelog after stable publication, then binds immutable
   evidence to the published tag. App assets may still be pending; record
   `appPlatforms` states for macOS, Windows, and Android, with aggregate
   `apps: attached` only when every canonical platform asset contract is
   complete, including a lowercase `sha256:<64hex>` digest for every required
   asset. Otherwise record `apps: pending`. Require `appcast: verified`
   only once the complete macOS zip/DMG/dSYM set is attached; record
   `appcast: pending` otherwise. Later canonical app attachments do not
   invalidate the immutable closeout snapshot. Replay requires every recorded
   asset name and digest to match exactly and preserves the recorded app,
   recovery, and asset fields byte-for-byte while recomputing authoritative
   release fields. Do not declare stable complete until it writes the immutable
   closeout manifest to the GitHub release. The drill must be within 90 days;
   private rollback commands remain in the maintainer-only runbook.
   When the main forward-port preceded publication, start initial closeout after
   Release Publish succeeds with `pnpm release:stable YYYY.M.PATCH --from closeout`
   using the saved orchestrator state, or dispatch
   `gh workflow run openclaw-stable-main-closeout.yml --ref main -f tag=vYYYY.M.PATCH`
   after a direct Actions publication. Unrelated source pushes do not poll for
   publication completion. Manual initial closeout or replay needs only `tag`
   when repository drill variables are configured. For a resumed activation
   waiting only on duplicate Docker approval, use manual `recover_resumed_activation=true`
   with `resume_original`, `resume_npm`, `resume_docker`, and `resume_activation`
   each set to its distinct `run_id/attempt`. Do not enable failed-parent recovery.
   For initial resumed closeout, dispatch on protected `main` with `closeout_pr`
   set to the merged main closeout PR number for this exact tag. Its merge commit
   supplies release metadata; dispatch `main` supplies tooling, macOS feeds and
   feed withdrawal history, which may land after the closeout. Existing-manifest
   replay uses the recorded `mainSha` instead and needs no PR number.
   This requires supported pinned workflow sources, successful approval and activation
   jobs, the original failed publisher, and independent successful npm and Docker proof.
   Leave the activation run's duplicate `docker-release` gate waiting until the
   stable closeout manifest is recorded. Do not approve, reject, or cancel it:
   initial closeout requires a waiting parent. This exception to prompt approval
   applies only to the duplicate gate, which supplies no publication proof.
   For checksum repair, repeat the same inputs even if that approval has settled.
   Only existing-manifest replay accepts a completed parent, including when the
   duplicate approval succeeded but Docker publication failed or was skipped. The
   recorded job IDs and independent publication proof must remain unchanged.
   Replay requires successful
   stable/full evidence with soak and blocking performance. Complete
   manifest/checksum pairs remain recorded without rewriting. Historical
   candidate-side skip-waiver receipt replay and repair remain unsupported: the original
   postpublish evidence binds its validation run, which a fresh run cannot
   replace. Preserve those artifacts and stop instead of overwriting them or
   publishing again to repair a receipt.
   Push runs are never cancelled by later `main` pushes; verification serializes
   per resolved stable tag.
7. Follow the [website publication owner](platform-publication.md#website) to
   verify public downloads. Its workflow can request a production rebuild and
   requires release/deployment authority; it is not a read-only check. Require
   success for that exact run and follow the owner's outcome reconciliation
   before retrying an uncertain dispatch.
   The orchestrator performs this gate even when immutable closeout assets
   already exist; those assets are not evidence of current website downloads.
   Record failed runs and permit a fresh verification on resume. Permit
   cross-repository Actions dispatch/read with `OPENCLAW_GH_TOKEN` in core.
8. A macOS build pulled from Sparkle on purpose (for example a crashing
   in-app update) is a third appcast state, not a contract failure. Withdraw
   it with a `main` commit whose subject is exactly
   `chore(release): withdraw the <version> macOS build from the Sparkle feed`
   and a `Refs #NNN` body line naming the incident; the closeout looks that
   marker up on `main` (`appcast.xml` history) only when the complete macOS
   asset set is attached and the newest `appcast.xml` entry is an older
   version than the release. It then records `appcast: withdrawn`,
   `appPlatforms.macos: withdrawn`, `apps: pending`, and
   `appcastWithdrawal: { commit, reason }` instead of the feed link checks;
   replay preserves those fields byte-for-byte. Any other feed mismatch still
   fails. The later patch release (for example `2026.9.7`) verifies its own
   appcast at its own closeout; the withdrawn record is never rewritten.
9. Finish with the [release retrospective](retrospective.md): once core publication,
   platform assets, and this closeout are terminal, write the report and open
   its `openclaw/tideclaw` PR with the shared issue-ledger update. The stable
   release is not done until that PR is open and its ledger check passes.

## Audit without per-commit fetches

Pin main and release SHAs, then explicitly fetch missing audit blobs in batches of
at most 1,024 through the existing source-acquisition owner
([RRI691](https://github.com/openclaw/tideclaw/blob/main/release/retrospectives/2026.11.1.md#L875-L882)).
Semantically compare release changes—including intermediate changes and merge
resolutions—against pinned main with `git --no-lazy-fetch`; report missing content
as an incomplete audit.

## Recover a failed publication parent

If publication succeeded but its parent failed, first repair and verify npm,
Docker, and GitHub publication. Manual closeout may then use
`allow_failed_publish_recovery=true` for that completed failed parent; automatic
closeout never enables it. Keep all publication evidence checks. If npm succeeded
in the original run and Docker in a separate recovery run, the checksummed
postpublish evidence must select both through `operatorRecovery.npmPublishRunId`
and `operatorRecovery.dockerPromotionRunId`. Closeout verifies both runs for the
exact requested tag; missing, expired, or mismatched evidence still blocks it.
