# Native release platforms

## Decoupling

Successful plugin npm publication precedes core npm. ClawHub runs
independently from its existing dispatch point and does not gate core, GitHub
finalization, main closeout, or the retrospective PR. Native app publication
(macOS, Windows, Linux, Android) runs in parallel and never gates npm: a native
failure is classified and fixed in parallel, not a reason to re-cut or re-run
npm validation. Each native lane starts as soon as its own prerequisites
exist, alongside npm publication rather than queued behind it: macOS from the
tag and exact source; the Linux and Windows publishers from
`finalize_github_release`, which they require.

Apps are independent publication tasks. They do not block npm, Docker, GitHub
release finalization, or stable main closeout. Record pending platforms
explicitly and call each complete only after its assets and updater evidence
verify. Beta automatically requests Gateway MSIX prereleases and Store
Development-flight delivery; other native publication remains opt-in.
Extended-stable never inherits these platforms.

## macOS

An explicit stable or full release request includes macOS publication unless
the operator limits its scope. Continue without a separate macOS consent step,
following the current owner-configured environment policy. Preserve enforced
rules and the exact-source validation, signing, and promotion checks.

Use `$release-openclaw-mac` for public handoff validation, release-ops
validation, signing/notarization preflight, and promotion. Use `$release-private`
for credential topology. A smoke-test artifact with ad-hoc signing proves no
release readiness. Real publish reuses the successful notarized preflight and
validation for the same tag/source SHA.

Start the macOS validate and preflight lanes as soon as the tag and exact source
are available. Follow the [validation owner](validation.md) for prerequisites;
the real publish reuses the successful preflight and validation.

The real publish (`openclaw-macos-publish.yml` in `openclaw/releases`) attaches
assets to the GitHub release whether it is still a draft or public. Let the
selected publisher activate the release after its required checks; do not
make a draft public to bypass a failed gate. See
[publication recovery](publication-recovery.md). A re-dispatched preflight for the same tag
and source resumes every variant from its newest checkpoint without rebuilding;
`ignore_checkpoints=true` forces a rebuild and `resume_notarization_run_id`,
`resume_notarization_run_attempt`, `resume_notarization_variant` only pin one
specific run. The appcast lands as an auto-opened PR
`chore(release): update appcast for <version>` that must be merged; macOS is
not complete until it is. Record preflight/publish run ids in the handoff.

For mac-only packaging/signing/workflow fixes after npm is published, preserve
the original tag and use `source_ref=release/YYYY.M.PATCH` plus
`public_release_branch=release/YYYY.M.PATCH`. Prove this source descends from the
tag and both validation and preflight select it. Do not mint a new npm release
identity for an app-only recovery.

The stable production Sparkle feed is `appcast.xml` on public main. Serialize
appcast-producing runs; prepare its signature before asset upload, then verify
the feed points to the published zip. Recover from the successful run's signed
`macos-appcast-<tag>` artifact or complete the workflow's appcast PR. Beta must
not update the shared production feed without a separate beta feed.

If release-ops publishing is unavailable, the private mac runbook owns the
local fallback on a credentialed real Mac: `scripts/package-mac-dist.sh`, asset
upload, then `scripts/make_appcast.sh` and the stable appcast commit. The package
must have the release bundle ID, nonempty feed URL, and numeric build at or
above the canonical Sparkle floor; correction tags need a higher `APP_BUILD`.
The appcast helper finds `generate_appcast` on PATH or in SwiftPM output.
Verify zip, DMG and dSYM zip assets, short version, numeric build, and stable
feed before declaring macOS complete.

## Linux

Regular stable publication automatically dispatches `Linux App Release Request`
from current `main` after GitHub activation, through both `OpenClaw Release
Publish` and `OpenClaw Release Button`. The request selects the immutable stable
tag and leaves `desktop-test-bundles=false`. A successful request is pending
publication, not proof that the Linux app shipped; follow its `Linux App Release`
builder and verify the AppImage, `.deb`, signed `latest.json`, and
`SHA256SUMS.linux-app.txt` before reporting Linux complete.

A successful request is reused even if its independent builder later fails;
recover the builder rather than expecting a core publication retry to rebuild it.

After Linux assets publish, complete the [website download handoff](#website).
Published GitHub assets alone do not complete the website's build-time links.

For independent recovery, dispatch `Linux App Release Request` from `main` with
the same `tag`. A default Linux-only retry reuses verified complete assets;
partial assets require targeted recovery, never rebuilding or clobbering
published bytes. Inspect an unconfirmed request before redispatching it.

The stable updater endpoint stays at `releases/latest/download/latest.json`.
Before a new latest release becomes visible, the publisher preserves the
previous usable Linux manifest with its original version, signature, and asset
URL. One post-build publisher writes immutable `OpenClaw-<version>-linux.json`,
advances the fixed `linux-stable` canonical manifest only forward, and mirrors
it to the current latest release. Asset completeness and unfinished channel
publication are separate: retrying complete public assets verifies and reuses
their bytes and identities, then completes only the remaining metadata work.
When Windows companion publication is enabled (see below), the signed Windows
updater manifest exists only in the building run until published, so a publication interrupted before `latest-windows.json` recovers by
rerunning that run's publish job (it passes its signed inputs and refuses any
byte mismatch); a fresh request reuses public bytes and cannot recreate it.

The immutable publication's asset inventory stays strict for the AppImage,
`.deb`, and `SHA256SUMS.linux-app.txt`. A non-Linux companion it records (the
Windows `.exe` or desktop-test macOS bundles) may be withdrawn by deleting the
release asset; status and stable closeout then report it as
`withdrawnCompanionAssets` while the immutable checksum file keeps its row. A
companion that is still present must match its recorded id, size, and digest.

Windows Tauri companion publication is temporarily disabled by
`WINDOWS_COMPANION_RELEASE: "false"` in `.github/workflows/linux-app-release.yml`:
release tags were shipping unplanned Windows installers from sources without
Windows local Gateway support. Until it is deliberately re-enabled, regular
releases build, sign, and publish only the AppImage, `.deb`, and
`SHA256SUMS.linux-app.txt` (a 3-asset Linux publication). Expect no
`OpenClaw-<version>-windows-x86_64.exe`, `latest-windows.json`, or
`windows-stable` update; treat any as unplanned and withdraw it. Opt-in
desktop-test requests still attach their test Windows installer but publish
no `windows-stable` channel. Re-enable by setting the switch to `"true"` in a
reviewed `main` PR before dispatching the request. This switch does not
affect the Windows Hub lane below.

An authorized Linux publication creates the `linux-stable` control release as
prerelease/non-latest when absent; ordinary PR validation never initializes it.
This tooling does not change shipped updater or
download URLs. Keep client cutover and signed installed-client migration under
separate approval; never claim local helper tests or unsigned packages prove it.

Creating `linux-stable` requires the release-owner GitHub App's contents and
workflows permissions; `GITHUB_TOKEN` is insufficient. For an approved client
migration, compare versions using the shipped old updater's comparator.

Core finalization does not depend on canonical Linux metadata. After successful
finalization/readback, a bounded detached mirror-only request uses the original
validated publisher identity. It does not wait for the metadata queue in the
core workflow. Dispatch acceptance is not success: cancellation, queue overflow,
timeout, and readback failures must remain visibly degraded. The mirror and
post-build publisher share serialization; Linux builds use a separate queue.
Each write revalidates the active executing writer and original parent attempt
after preparatory reads, including after a deletion and before its replacement.

Public readback of API-confirmed metadata allows up to 120 seconds of scheduled
backoff for GitHub CDN convergence. Downloads and API checks add their own time.
Bundles and assets without an API digest remain fail-fast. On exhaustion, retry
readback, not uploads or builds.

Verify both canonical and legacy endpoints after publication, including when a
newer Gateway release appeared during the Linux build. If canonical metadata is
missing after an interrupted deletion, normal publication refuses recovery.
Have the release owner reconcile it explicitly: preserve the
last verified Linux floor and all intervening publication evidence, exclude
other writers, revalidate release/source/inventory and immutable bytes, and
read back both endpoints. Version/hash inputs or current Gateway `latest` alone
cannot establish forward order. Stop on ambiguous history.

## Windows Gateway MSIX

Regular stable publication to npm `latest` and beta publication to npm `beta`
request `Windows Gateway Release Request` after GitHub activation, through both
`OpenClaw Release Publish` and `OpenClaw Release Button`. Alpha and extended-stable
do not request Gateway MSIX publication.

The detached request dispatches `gateway-msix.yml` from packaging `main` with
`signing_mode=official`, `publish_release=true`, and
`request_store_publication=true` for both stable and beta. It supplies the signed
tag's full source SHA as `openclaw_ref`. Beta additionally sets
`release_channel=beta` and the exact published `gateway_version`, rather than
following a moving beta selector. Stable leaves `gateway_version` unset: that
stable input selects an older compatibility payload, not the current release.
Opted-in packaging preflight rejects a captured payload that differs from its
release identity, including a stable selector that advanced before capture.

Packaging owns source and artifact authorization, installed upgrade proof,
protected Azure signing, and permanent x64, ARM64, and bundle assets. Stable
publishes a GitHub release eligible for Latest; beta publishes a prerelease, never
Latest. Packaging serializes publication and compares Windows package versions
against current Latest so a delayed older build cannot move it backward. Both
retain the separate unsigned Store bundle and attempt-bound witness.

Core finishes after recording the accepted build run. It does not poll the build
or dispatch the central Store publisher. Packaging's completion-triggered adapter
runs only after the entire build succeeds. Before acquiring its request token,
it checks the canonical main-branch build and its unique current-attempt witness,
including the explicit automatic opt-in, run ID, attempt, packaging commit, and
stable/beta channel. Ordinary manual builds and old witnesses do not opt in.
The adapter requests `{product: gateway, run_id: <build>, channel: development
| production, automatic: true}` from `openclaw/releases`; beta never targets
Production. The central publisher independently validates the source snapshot,
release identity, published release, exact artifact, and bundle hash. No Store
credential or package bytes pass through core's request job.

Core requests a token scoped to core and packaging, with Actions write and
Contents read. Packaging separately requests an Actions-write token scoped to
releases. The release GitHub App must be installed on those repositories. The existing
`GH_APP_PRIVATE_KEY` supplies the scoped installation tokens; no PAT is needed.
The central publisher owns source run/attempt,
artifact, and bundle-hash validation, Store credentials, and the
`microsoft-store-gateway` environment requiring release-manager approval for
**both** destinations. It also owns the configured Development flight and the
operational activation flag for automatic Development requests. A disabled flag
is a recorded non-delivery outcome, not proof that a beta reached the flight.
Core has no Store credential, flight GUID, or second activation policy. Central
workflow and publisher code require release-manager review.

Land packaging's `request_store_publication` input and completion adapter before
this core caller. An older packaging workflow rejects the new input. Before
enabling automatic requests, verify that
[Windows packaging](https://github.com/openclaw/openclaw-windows-packaging/blob/main/docs/microsoft-store.md#activate-the-centralized-publisher)
can publish signed beta prereleases, retains the unsigned Store bundle and witness
for the current build attempt, and requests Store publication instead of submitting
packages itself. Complete the
[central publisher cutover](https://github.com/openclaw/releases/blob/main/docs/windows-store-publishing.md#administrator-cutover):
configure central protection and exclusive Store federation and revoke packaging's
old Store federation. Cut updated protected release tooling for both core release entry
points; merging core alone does not update an existing frozen tooling cut.

A successful core request means the packaging build was dispatched, not that a
GitHub release, Store approval, or delivery succeeded. Follow the linked packaging
run and its completion request, then the central run for activation status,
release-manager approval, and its Store receipt. Certification and delivery
availability need separate verification. Neither core/npm publication nor the
detached request waits for MSIX builds, approval, or Store acceptance. There is
no fixed-duration polling window that can abandon a longer build.
Repeated publication reuses the original request, including failed requests.
Recover the retained packaging run and inspect existing central requests before
using the manual Store adapter; do not rerun the core request or blindly retry
an ambiguous dispatch. Evidence is retained for 90 days.

## Approve automated Windows Store requests

Tideclaw (`tideclaw-bot`, a `release-managers-openclaw` member) approves
automated Windows Store requests without asking again: Gateway and Companion,
Production and Development. These are `openclaw/releases`
`windows-store-publish.yml` runs that a packaging or `openclaw-windows-node`
completion adapter dispatched with `automatic: true`; the run name reads
`Store approval · <product> · <channel> · source run <id>`. The
`microsoft-store-gateway` or `microsoft-store-companion` environment approval is
the remaining gate. npm or GitHub release authority is neither required nor
consumed.

Approve promptly. Each product has one serialized queue: a waiting run blocks
every later request, and GitHub cancels all but the newest pending one, so an
unapproved Store run silently drops releases. Check for waiting runs whenever a
Gateway or Companion release publishes, during closeout, and in any Windows
status report:

```bash
gh run list --repo openclaw/releases --workflow windows-store-publish.yml --status waiting
```

Before approving, confirm the source run is the canonical build of a published
release whose channel matches: stable to Production; Gateway beta or Companion
alpha to Development. When a newer automated request for the same product is
pending, cancel the older waiting run instead of approving it so the newest
release ships. Partner Center refuses a submission while another is pending
certification; record that failure as non-delivery and request again after
certification rather than retrying blindly. Manual requests (`automatic: false`)
and initial-draft bootstrap submissions still need operator direction. Record
each approval and its Store receipt in the release retrospective.

## Windows Hub

The optional parent inputs `windows_node_tag` and
`windows_node_installer_digests` are supplied together. The source tag must be
exact and non-prerelease, with candidate-approved digests. The detached Windows
child runs after GitHub finalization; failure does not keep the release drafted.
To attach later or recover promotion, use the original publisher's attested
`windows-release-approval-<run-id>-<attempt>/approval.json`. Its `release` object
supplies `parentRunId`, `parentRunAttempt`, `toolingRef`, and `releaseTag` for the
variables below. The child binds its executing ref and SHA to that approval; the
attested target is checked against the original signed tag object.
Keep the original tooling ref; dispatching from current `main` does not recover
a protected-tag publisher's approval.

The approval must come from a publisher containing this Windows approval
contract and remain within its 30-day artifact retention. Missing or expired
approvals cannot be reconstructed from current tooling. If Windows was selected
originally, reuse the exact source tag and digests. If it was omitted, explicit
recovery selects the pinned installers under the Windows writer's `npm-release`
environment approval without republishing npm. Complete that environment review
before expecting uploads; cancelled or superseded publisher attempts are refused.

With release-owner publication authority:

```bash
ghx workflow run windows-node-release.yml --repo openclaw/openclaw --ref "$RELEASE_TOOLING_REF" \
  -f tag="$RELEASE_TAG" \
  -f windows_node_tag=vX.Y.Z \
  -f expected_installer_digests='{"OpenClawCompanion-Setup-x64.exe":"sha256:<approved-x64-sha256>","OpenClawCompanion-Setup-arm64.exe":"sha256:<approved-arm64-sha256>"}' \
  -f release_publish_run_id="$RELEASE_PUBLISH_RUN_ID" \
  -f release_publish_run_attempt="$RELEASE_PUBLISH_RUN_ATTEMPT" \
  -F direct_release_recovery=true
```

A failed-writer retry reuses its successful validation artifact by ID. After
that artifact's seven-day retention, rerun validation with the still-valid
original approval.

Windows promotion uploads the two installers and checksum manifest sequentially,
rechecking current authority before each upload; these writes are not atomic.
Cancellation is asynchronous, so an in-flight upload may complete and previously
uploaded assets remain published. After interruption, reconcile the actual asset
names and digests against the approved bytes before retrying with a still-valid
original publisher approval. A superseded publisher attempt remains denied;
replaying its old approval does not authorize recovery.

Verify canonical x64/arm64 installer assets and
`OpenClawCompanion-SHA256SUMS.txt`, expected Foundation Authenticode signer, and
redownloaded checksums. Recovery rejects unexpected contract asset names and
replaces expected assets with pinned bytes. Never republish npm for an app
failure. Website links must resolve to these assets at the intended stable tag;
verify a `latest` redirect before relying on it.

## Android

Current Android releases use the independent Play workflow. Current source has
no Android version manifest, so Gateway publication skips Android. Legacy
tagged-source recovery retains its existing pin eligibility, qualification,
protected approval, signing, and verification requirements. APK builds without
a legacy manifest derive their defaults from the root package version.

## Website

`openclaw/openclaw.ai` owns deployment and build-time companion download links.
After macOS, Linux, or Windows assets publish, use its existing **Companion
Downloads (deployed)** workflow, not an empty commit or a direct Vercel CLI deploy:

```bash
gh workflow run companion-downloads-deployed.yml --repo openclaw/openclaw.ai --ref main
```

This is a deployment-capable operation: use it only under release/deployment
authority. The operator needs GitHub permission to dispatch that site's workflow.
The project owner separately configures a production `main` Vercel Deploy Hook
and stores its URL as the site's `VERCEL_COMPANION_DEPLOY_HOOK` repository secret.
The workflow uses that credential; the operator does not need a Vercel CLI token.
A CLI permission denial therefore does not establish that this route is unavailable.
Follow the site's [deployment instructions](https://github.com/openclaw/openclaw.ai#companion-downloads)
for setup and read-only download checks; never print or copy the hook URL into a PR.

The workflow skips deployment when production is already current. Otherwise it
requests one rebuild and verifies both `/` and `/install/`, the expected site
source SHA in `/site-release.json`, and the real download responses. Record the
workflow run and its terminal result, not just dispatch acknowledgement. Preview
and deployment-status checks remain read-only.

Missing-hook failures require project-owner setup, not broader CLI privileges.
If a requested deployment times out or site `main` advances, inspect its outcome
before retrying. Do not republish the apps or edit website content to trigger a build.
