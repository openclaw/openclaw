# OpenClaw iOS Versioning

OpenClaw iOS releases retain their gateway association while allowing multiple
public App Store releases for one gateway version. The release planner derives
the active release identity from the repository and App Store Connect.

## Goals

- keep the associated gateway version recognizable
- support multiple public iOS releases per gateway version
- support multiple candidate builds per App Store version
- calculate every release identity from the current release state and make it inspectable before upload
- keep Apple bundle fields valid for App Store Connect
- generate version-specific App Store release notes from changes since the last public build

## Version model

An iOS release has three independent identifiers:

- gateway version `G = YYYY.M.P`, for example `2026.7.2`
- App Store revision `R`, a single digit from `0` through `9`
- build number `B`, a positive integer scoped to the exact App Store version

The App Store version appends the revision directly to the gateway patch with no padding:

```text
AppStoreVersion(G, R) = YYYY.M.concat(P, R)
```

Examples:

| Gateway | Revision | App Store version | Candidate builds |
| --- | ---: | --- | --- |
| `2026.7.2` | legacy `0` | `2026.7.2` | closed history |
| `2026.7.2` | `1` | `2026.7.21` | `1`, `2`, `3` |
| `2026.7.2` | `2` | `2026.7.22` | `1`, `2`, ... |
| `2026.7.3` | `0` | `2026.7.30` | `1`, `2`, ... |

Historical exact versions through `2026.7.2` are grandfathered as read-only
release history and consume revision zero for their gateway. That explicit
cutover keeps later appended versions such as `2026.7.21` from being mistaken
for a future gateway's exact legacy release. The release tooling does not target
exact versions again; all future uploads use the appended single-digit format.

## Release commands

Run **iOS Store Release** in GitHub Actions from `main` with the default **release**
operation. With the GitHub CLI:

```bash
gh workflow run ios-store-release.yml --ref main
```

The same store release runs automatically every **Monday at 11:00 AM Pacific**,
using `America/Los_Angeles` for daylight saving time. Weekly releases require
native qualification and use `ios-store-release`; they are independent of the
daily TestFlight enable switch. Only weekly store runs send Discord results.
See [weekly mobile releases](https://github.com/openclaw/openclaw/blob/main/contributing/ci/scheduled-workflows.md#weekly-mobile-store-releases)
for notification setup and scheduling behavior.

Or use the same release entry point from a clean local `main` checkout that matches
`origin/main`:

```bash
pnpm ios:release:upload
```

GitHub releases freeze the `main` commit selected when the workflow is triggered,
even if `main` advances while the run is queued. Local releases freeze current
`main`. The entry point freezes the live plan, generates and reviews release
notes from Git history, and saves them in an immutable JSON
artifact. It builds that source in an isolated worktree, uploads the IPA, records
its source, and waits for processing. It then stages the saved notes and selects
the processed build on the editable App Store version. The release does not edit tracked files, create
preparation commits, or open metadata PRs. App Review submission remains manual.

Notes generation requires `OPENAI_API_KEY` alongside the existing signing,
App Store Connect, and repository credentials.

Inspect the read-only plan separately:

```bash
pnpm ios:release:plan -- --json
```

The planner's `--version`, `--revision`, and `--build-number` options are checked
overrides, never alternate release identities. No release arguments are required. Local archive validation still requires explicit values:

```bash
pnpm ios:release:archive -- --version 2026.7.2 --revision 1 --build-number 3
```

Store and TestFlight CI archives reuse Xcode's content-addressed compilation cache.
Only compiler-cache storage is transferred; DerivedData, signed archives, IPAs,
and signing material are excluded. Transfers are optional and time-limited, so a
cache miss still compiles and validates the release normally. The cache is shared
by both destinations and separated by Xcode build, runner OS, and architecture;
the compiler invalidates entries when its inputs change.

Local releases use the same archive path. To retain compiler results locally, set
`OPENCLAW_IOS_COMPILATION_CACHE_DIR` to a dedicated directory, such as
`$HOME/Library/Caches/openclaw/ios-release-cas`. Leave it unset to use the ordinary
archive behavior. Deleting that dedicated directory discards only cached compiler
results. Archive/export validation and upload behavior are unchanged.

## TestFlight distribution

Run **iOS Store Release** with operation **testflight** from `main`:

```bash
gh workflow run ios-store-release.yml --ref main -f operation=testflight
```

The same local entry point accepts the destination explicitly:

```bash
OPENCLAW_TESTFLIGHT_GROUP_ID="<EXTERNAL_GROUP_ID>" pnpm ios:release:upload -- --destination testflight
```

The TestFlight schedule runs daily at **7:00 AM America/Los_Angeles**, including
daylight saving time. GitHub may delay scheduled jobs. Both release destinations
share the `ios-release` concurrency lock. Manual and scheduled TestFlight runs
skip native release qualification; App Store releases require it to pass.
TestFlight uses the main-only `ios-testflight` environment without per-run
approval; App Store staging retains `ios-store-release` and its approval rules.
See [environment setup](fastlane/SETUP.md#github-actions) for activation and
credentials.

TestFlight uses the existing **External Testing** group, pinned by
`OPENCLAW_TESTFLIGHT_GROUP_ID`, and the beta metadata configured in App Store
Connect. The preflight validates group ownership and external-testing status,
and required beta contact and review information before archiving. It does not capture store screenshots, stage listing metadata, select
an App Store build, or submit a public App Store version for App Review.

Apple reviews the first external build of each version. Later builds of an approved
version normally reach testers without another review. The planner therefore keeps
uploading to the newest approved version without a pending review until its App Store release closes it, even
when the root package version is newer. The app and TestFlight show that approved
version; the build number and Git commit identify the source.

When an App Store release will close the approved version, the planner submits one
build of the current gateway version for beta review. It continues with the approved
version while that review is pending. If no approved version remains open, the planner
keeps uploading to the version in review. Those builds are not submitted for external
testing and have the outcome `internal-only`: an internal group with automatic
distribution receives them, and external testers get the next build uploaded after
Apple approves the version. An unchanged source SHA is skipped when a build is awaiting
review, or when its own build is available to testers and the group, notes, and
automatic notification settings are verified. Each skip or deferral records its reason in
`testflight-result.json` and shows a warning on the workflow run.

If the planned version already has a build from the same source that is selected by
the App Store draft, is ready for beta submission, and has no beta notes, TestFlight
reuses it. An approved older version instead gets its own build, which skips that
review. The attempt saves
a TestFlight plan and new beta notes, then stages that exact build without another
archive or upload. Builds with existing beta notes require their saved recovery
artifacts so a partial distribution cannot silently regenerate its notes.

After upload, the pipeline saves the immutable source ref before waiting for
processing. It then writes the saved What to Test notes, assigns the external
group, and submits for TestFlight review
when the build is eligible. Automatic tester notification distributes the build
after Apple approves it. Distribution readback checks the external group,
automatic notification, and exact saved notes up to 12 times, with 10 seconds
between mismatches. Only reads repeat; distribution is not resubmitted. If the
checks still disagree, the error names the mismatched fields for saved-artifact
staging recovery. The result distinguishes pending review from a build
available to testers; the runner does not wait for human review. Apple determines
whether each build requires review, so the schedule is a daily distribution
attempt rather than a guarantee of daily availability.

If distribution fails after upload, use [staging recovery](#staging-recovery)
with the saved artifacts. Recovery reads the destination from `ios-plan.json`
and resumes the same build without another upload or regenerated notes.

## Screenshot-only validation

Run **iOS Store Release** with operation **screenshots** and select the candidate
branch to exercise the release screenshot lane without an upload. This job runs
on `xcode-27-xlarge`, matching the release and qualification jobs. It checks out
the exact selected commit and runs the same local command:

```bash
pnpm ios:screenshots
```

The command builds the simulator app, captures four screenshots each on iPhone
and 13-inch iPad, and captures the Apple Watch screenshot. It does not generate
release notes, archive an IPA, or access signing assets or App Store credentials.
Both upload operations remain restricted to `main`.

Capture creates a fresh simulator for each selected device type and runtime,
then shuts down and deletes that exact simulator before starting the next one.
An already running simulator stops the command before capture; shut it down
when it is no longer in use and rerun. This changes only the screenshot
environment, not the app's rendered states.

Each iPhone or iPad runs its four screenshot tests in one XCTest session. Every
test launches and terminates the app independently, using its explicit destination
and screenshot fixtures. The lane requires all four tests to pass exactly once
and all four fresh PNGs to exist; failures stop capture without retrying. One
result bundle and one attempt record are retained per device.

Immediately before Watch capture, the shared lane resolves the runtime and creates
its simulator. CI can repair a missing or unavailable Watch runtime once, including
when it disappears during the phone or tablet captures. The repair replaces only
the selected Watch runtime's registered image, or installs it if absent, and logs
runtime availability, image state, and mounted-path existence without filesystem
paths. Local runs leave runtime installation to the operator. Boot and capture
failures still stop the lane without retrying screenshots. Before creating the
Watch simulator, CI waits up to two minutes for pending Watch runtime cleanup:
the selected Watch runtime must have one `Ready` registration, an actual mount,
and an existing runtime bundle. When a mounted, ready replacement exists, CI
retires only its unmounted `Unusable` registrations and keeps their shared asset.
`Deleting` registrations remain owned by CoreSimulator. The lane does not boot a
simulator on a volume it is still removing.

A patchable Watch cryptex mounted through the plain disk-image fallback can be
re-imported by CoreSimulator's periodic scan, shutting down an active Watch. CI
stabilizes that fallback before simulator creation: clone its same-version runtime
DMG into a temporary directory, retire the original image and MobileAsset through
`simctl runtime delete`, then stage the clone with `simctl runtime add`. Import
requires the old asset to be gone; the replacement must be `Ready` and `Verified`
with an existing runtime bundle. The temporary clone is removed on success or
failure. This also applies when the one-time missing-runtime download produces
the same fallback. Healthy cryptex mounts and already staged disk images skip this
repair. Local runs leave installation to the operator.

An unavailable runtime can still have its downloaded fallback DMG. Repair checks
for that package before deleting the registration and uses the same clone-and-stage
path. This avoids downloading the asset again and creating shared registrations
whose cleanup can remove the replacement runtime. Missing cached packages keep
the existing delete-and-download repair. If Apple removes only the
registration, repair waits up to two minutes for the retained asset to re-register
before the existing targeted deletion retry; a temporarily empty inventory does
not establish that cleanup finished.

Registrations already marked `Deleting` are left to CoreSimulator and excluded
from repair candidates. More than one remaining registration still stops the
repair before it deletes anything.

If Apple removes the Watch runtime registration but cannot reclaim its MobileAsset,
CI follows Apple's recovery instruction once: scan and mount orphaned runtimes,
resolve the selected Watch image again, and retry its deletion before downloading.
Other errors or a second deletion failure stop the repair. The replacement must
report `Ready` with an existing mounted runtime directory before simulator creation.

The screenshot-only job enables `OPENCLAW_SNAPSHOT_DIAGNOSTICS=1`. To collect the
same diagnostics locally:

```bash
OPENCLAW_SNAPSHOT_DIAGNOSTICS=1 pnpm ios:screenshots
```

Phase timings, simulator counts, and sanitized startup and crash facts are recorded in
`apps/ios/build/screenshot-diagnostics.json`. Resource observations come from the
separate [background timeline](fastlane/SETUP.md#temporary-resource-investigation),
without blocking screenshot phases on native resource probes. The separate
`capture-attempts.json` ledger records device invocations in schema version 2.
The release evidence manifest uses the same version and includes the exact four
passing test identities for each iPhone and iPad bundle.
GitHub retains both files and fixture PNGs in
`ios-screenshots-<run-id>-<run-attempt>`. Raw Xcode logs and XCTest result bundles
are excluded from the uploaded diagnostics.

## Apple bundle mapping

Gateway `2026.7.2`, revision `1`, build `3` maps to:

- `OpenClawCanonicalVersion = 2026.7.2`
- `CFBundleShortVersionString = 2026.7.21`
- `CFBundleVersion = 3`

Local development builds continue using the normalized gateway version as the
marketing version. Release preparation supplies the explicit revision and
therefore the appended App Store version.

## Revision and build lifecycle

- A revision is reserved once its App Store version record is created and is
  never reused.
- Awaiting, processing, failed, and complete uploads stay on the same App Store
  version and increment only the build number.
- After an App Store version is distributed, another public release for the
  same gateway uses the next revision and resets its build number to `1`.
- Build numbers come from the highest App Store Connect `buildUploads` record
  for the exact version plus one. Failed local archives do not consume build
  numbers; every Apple-visible upload reservation or attempt does.
- App Review submission remains manual.

Before screenshot or archive work, the App Store destination checks App Store Connect:

- an absent version may be created during metadata staging
- the one editable version for the current gateway is reused
- a locked or in-review version fails the run
- an unreleased revision present only in build-upload history is retried
- a distributed version requires the next revision
- multiple active versions, a different active gateway, and unknown upload
  states block the upload until a person resolves them

Only one iOS release uploader may run at a time. The pipeline rechecks the
exact plan after local archive and Transporter validation, immediately before
its first App Store mutation. After upload it waits up to one hour for Apple
processing, then fails the attempt rather than polling indefinitely.

## Release notes

The notes baseline is the exact build attached to the latest public App Store
version. Later TestFlight candidates do not advance it. Previously public
versions that were replaced or removed from sale remain release history. A
missing or ambiguous attached build stops planning; an empty baseline is valid
only when the app has never had a public version.

The shared generator resolves that build's immutable source ref, examines the
changes through the selected source SHA, and saves reviewed en-US text in
`release-notes.json`. The artifact records its source, store identity, baseline,
and content hashes. Both the CLI and GitHub Action upload the same saved text.
Missing or mismatched artifacts fail before upload; the store path never falls
back to a changelog. A changed public baseline during preparation stops the
attempt before its first store write.

For a new upload, notes generation runs alongside archive and export on the same
runner, after any Store screenshot capture. Both tasks use the frozen source and
release plan. Upload and metadata staging require a successful archive and
validated notes. If the build fails, the lane waits for the notes process to
finish within its existing generation budget before collecting artifacts and
returning the failure. Distributing an existing build and staging recovery do
not start an archive.

Generation first shortlists up to ten changed files from a compact inventory and
commit subjects. Focused endpoint diffs support the notes; current source and
build configuration check feature availability. Localization catalogs contribute
structural summaries instead of raw translation diffs. A separate factual review
can request one correction. Each stage reports progress, with at most five model
stages per audience. Each stage permits one SDK retry for a transient connection,
timeout, or retryable API failure. A response that exhausts its output-token limit
gets one retry with a larger allowance. Refusals and content filtering stop
generation without that retry. Status, incomplete reason, and token counts appear
in diagnostics without response content. All attempts share the unchanged
five-minute generation budget. Exhausted budgets or unapproved notes stop
preparation before upload. Retrying a saved, valid artifact reuses its exact text
without another model call.

After Apple accepts the IPA upload, the pipeline records its source ref before
waiting for processing. It then writes What's New, selects that exact build, and
reads both back. For the sole first App Store version, Apple has no What's New
field: the pipeline retains the
notes artifact and selects the build, reporting that omission explicitly.

`apps/ios/CHANGELOG.md`, `pnpm ios:release:cut`, and
`pnpm ios:version -- --field releaseNotes` remain historical changelog tools.
They do not supply notes or gate store uploads. Version checks and local archive
validation do not require changelog preparation.

## Source of truth and generated files

Source files:

- root `package.json`: default gateway version for local builds and release planning
- App Store Connect versions and build uploads: revision/build lifecycle state
- explicit release arguments: checked overrides only
- Git history and the latest public build source ref: release-note evidence
- `apps/ios/CHANGELOG.md`: historical human-maintained notes
- `apps/ios/VERSIONING.md`: versioning contract

Generated or derived files:

- `apps/ios/build/Version.xcconfig`
- `apps/ios/build/AppStoreRelease.xcconfig`
- `apps/ios/SwiftSources.input.xcfilelist`
- `ios-plan.json` and `release-notes.json` in the printed recovery directory
- `testflight-result.json` for TestFlight outcomes, including skips and pending review
- temporary Fastlane metadata for screenshots and the App Review attachment

The implementation is split across:

- `scripts/lib/ios-version.ts`: version validation, encoding, and historical changelog rendering
- `scripts/lib/ios-release-plan.ts`: repeatable revision/build selection and
  changelog cutting
- `scripts/ios-version.ts`: JSON, shell, and single-field queries
- `scripts/ios-release-plan.ts`: pure planner CLI used by the Fastlane adapter
- `scripts/ios-release-{plan,cut}.sh`: public planning and cutting entry points
- `scripts/ios-sync-versioning.ts`: version-input validation
- `scripts/lib/mobile-release-notes.ts`: shared notes generation, review, and artifact validation
- `scripts/mobile-release.mjs`: isolated preparation, upload orchestration, and staging recovery
- `scripts/ios-release-upload.sh`: guarded Fastlane upload wrapper invoked by the release entry point
- `apps/ios/fastlane/Fastfile`: remote preflight, build allocation, metadata,
  archive, validation, and upload

## Release SHA tracking

Successful uploads record the exact App Store version and build:

```text
refs/openclaw/mobile-releases/ios/<CFBundleShortVersionString>-<CFBundleVersion>
```

For example:

```text
refs/openclaw/mobile-releases/ios/2026.7.21-3
```

The ref is checked before archive/upload work and created after App Store Connect
accepts the upload, before waiting for processing. Existing refs are immutable.
Their presence records the uploaded source, not successful processing or staging.
A processing timeout preserves the ref and saved notes, so staging can resume
without another archive or upload.

Source-ref reads and writes tolerate recognized transient Git failures, including
GitHub's workflow-check timeout, with up to four attempts and waits of 5, 10, and
20 seconds. Every push is reconciled against the remote ref before another
attempt; an unreadable remote never authorizes another push. Authentication
failures and conflicting source SHAs stop the release. These retries do not
repeat the build or upload.

## Normal workflow

1. Commit and land the app changes on `main`.
2. Run **iOS Store Release** from `main`, or run `pnpm ios:release:upload` locally.
3. The pipeline generates notes, captures screenshots, archives, uploads, and
   stages the processed build and saved notes for manual App Review submission.
4. If preparation or upload fails, inspect the failing step and store state
   before retrying. Every Apple-visible attempt consumes its build number.
5. Review and submit the selected build manually in App Store Connect.
6. After distribution, the next run allocates the next App Store revision.

## Staging recovery

If upload succeeded but processing, saving notes, selecting the App Store
build, or completing TestFlight distribution failed, retain the printed recovery
directory or download its workflow artifact.
Retry staging from a clean checkout containing any staging fixes, using that
original saved state:

```bash
node scripts/mobile-release.mjs stage --platform ios --recovery-dir /path/to/recovery
```

This runs the current checkout's staging tooling, verifies the immutable upload
ref, and restores the original source if needed to validate the saved notes and
build identity. The staging fixes do not change the uploaded source. Recovery
does not generate new notes, replan a release, build, or upload another IPA.
It waits up to one hour for the saved build to finish processing before staging.
App Store Connect credentials
are required. Invalid or expired builds and mismatched source stop recovery for
human resolution. App Store recovery also refuses a locked version or newer
selected build. TestFlight recovery uses the saved group identity and existing
review submission, and records the current distribution state. Partial staging
can be retried with the same command after the cause is fixed.

The recovery directory contains the saved plan and notes, the TestFlight result
when applicable, any exported signed binaries under `artifacts/`, and screenshot fixture PNGs and the capture-attempt
ledger under `screenshot-diagnostics/`. Raw Xcode logs and XCTest results are
excluded because they can contain credentials. Failed local attempts also keep
their source worktree; staging recovery can restore source from the immutable
upload ref. CI retains the recovery, binary, and screenshot artifacts for 30 days.
Binary and screenshot ZIPs can contain their recovery subdirectories or matching
`source/apps/ios/` build paths when an interrupted command did not finish collection.
Keep the original notes artifact for staging recovery; a source SHA alone cannot
reconstruct the exact reviewed text.

If no successful upload ref exists, inspect App Store Connect before taking
further action. An uncertain upload must not be repeated blindly. A failed ref
write reports its record-only recovery command; reconcile that upload before
using staging recovery.

Agent-driven uploads must use `pnpm ios:release:upload`. Report the failing step
and use this recovery path only for an already uploaded build. App Review
submission remains manual.
