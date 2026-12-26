# OpenClaw Android Versioning

Google Play releases calculate their version and build numbers for each run.
There is no independently pinned Android version. Local builds derive their
default version from the root `package.json`; saved release plans reproduce exact
store identities. Normal Gateway releases do not publish Android APKs; the
protected APK workflow remains available for APK builds and legacy recovery.

## Version model

- Google Play uses the same public version format as iOS: for Gateway version `G = YYYY.M.P` and revision `R`, `versionName` is `YYYY.M.concat(P,R)`. Revision is one digit, `0` through `9`, and Android advances independently of iOS.
- Candidates reuse the highest revision for `G` until that revision is public on either the phone or Wear production track. The next candidate then advances the revision. A new Gateway version starts at revision `0`; an existing legacy public release of the same `G` counts as revision `0`. After revision `9` becomes public, advance the Gateway version.
- `buildNumber` starts at `1` for each revision and increases for each candidate. It identifies an attempt independently of the public version and native Android codes.
- Store `versionCode` values are sequential integers. Given the highest live APK/AAB code, recorded store code, or legacy cutover code, the next phone code is `max + 1` and Wear is `max + 2`. Both must be at most `2,100,000,000`. Store codes no longer pack a date or reserve two-digit form-factor ranges.
- Google Play releases save `schemaVersion: 2`, `gatewayVersion`, `revision`, `buildNumber`, `version`, `versionCode`, `wearVersionCode`, `legacyMaxVersionCode`, `sourceSha`, and `releaseNotesBaselines` in `android-plan.json`. `OPENCLAW_ANDROID_RELEASE_PLAN` selects that file for the build; its source SHA must match the checked-out commit.
- Store release notes are generated with OpenAI from source changes since each form factor's public release. `OPENCLAW_MOBILE_RELEASE_NOTES` selects the saved notes JSON artifact, bound to the source SHA and planned release identity.
- Local builds and ordinary archives derive their defaults at build time from the root `package.json`: version `YYYY.M.P`, phone code `YYYYMMPP01`, and Wear code equal to the phone code plus `50`. A root-package correction suffix `-N` advances the phone code by `N`; prerelease suffixes do not change the local code. These defaults are for development and local validation, not a substitute for a planned Play release. No separate Android version manifest or generated version-properties file is maintained.
- Store uploads use the saved generated release notes, not a separately pinned Android changelog version.

For example, Gateway `2026.9.4` produces public version `2026.9.40` at revision
`0`, then `2026.9.41` at revision `1`. If the highest native code is
`2026090451`, the next candidate uses phone `2026090452` and Wear `2026090453`.
Another candidate keeps its public version until that revision is public and
uses the next build number and native code pair.

Revision selection observes current public store state. Play does not expose a
complete history of obsolete releases, so a revision published and rolled back
between runs cannot be detected automatically. Staged, halted, or ambiguous
current production releases stop planning; resolve them before another run.

Historical uploaded APK/AAB codes count toward the next code's minimum, regardless
of their old numbering format. Their digits do not establish a version or form
factor. Each current public build must have a matching release source ref before
planning can use it as a release-note baseline. An unmapped public build stops
planning so its version and source can be verified.

## Commands

```bash
pnpm android:version
pnpm android:release:signing:plan
MATCH_PASSWORD=<signing repo password> pnpm android:release:signing:sync:pull
pnpm android:release:preflight
```

`pnpm android:version` displays the local build defaults. Store uploads validate
their saved plan and generated notes separately.

## Release Workflow

Store releases also run every **Monday at 11:00 AM Pacific**, using
`America/Los_Angeles` for daylight saving time. The weekly schedule follows the
manual `release` path below, including qualification, phone/Wear screenshots,
and the `android-store-release` environment. It is independent of
`ANDROID_INTERNAL_ENABLED`. Only weekly store runs send Discord results; see
[weekly mobile releases](https://github.com/openclaw/openclaw/blob/main/contributing/ci/scheduled-workflows.md#weekly-mobile-store-releases)
for notification setup and scheduling behavior.

Both operations fetch the selected commit's complete ancestry without fetching
unrelated branches, tags, or historical file contents. Git fetches historical file
contents on demand when release notes read them. The release owner separately
fetches current `main` for its ancestry check and each public phone/Wear source
ref for release notes, retaining the same blobless filter.

Compare read-only history acquisition against a base revision without building
or uploading a release:

```bash
node --import ./scripts/tsx.mjs scripts/bench-android-release-history.mts \
  --remote <repository-url> --source <main-sha> --base <base-revision> \
  --baseline-ref <public-phone-ref> --baseline-ref <public-wear-ref>
```

This runs five serial pairs with fresh Git object stores, compares release-note
inventories and selected evidence, and reports acquisition time and object bytes.

1. Run the manual **Android Store Release** GitHub Action from `main` with its default `release` operation. The upload uses the `android-store-release` environment and freezes the commit selected at dispatch, even if `main` advances while the run is queued. The `internal` operation and daily schedule use the same release owner with the differences described below.
2. The workflow derives the Gateway version from the root `package.json`, selects the Android revision from source refs and current public releases, and chooses the next sequential phone/Wear codes above the uploaded and recorded codes. It refuses a version regression, an exhausted revision or native code range, and uploaded new-format codes whose source refs are missing.
3. Planning identifies the public releases in `production` and `wear:production`. OpenAI generates separate phone and Wear notes from changes since those releases. Internal uploads do not advance the public baseline. Staged, halted, or ambiguous public releases stop preparation.
4. The workflow saves the plan and generated notes for the selected clean source commit. Fastlane and Gradle consume those artifacts at runtime. No tracked release files, preparation commits, or follow-up PRs are needed.
5. The upload lane validates auth, signing, and version metadata, then captures phone and Wear screenshots. It generates the phone and Wear notes while building both signed AABs together in one Gradle invocation. Both operations must succeed before upload; the lane validates the saved notes and rechecks the public baselines before uploading both AABs, metadata, and screenshots in one Google Play edit. A changed baseline stops the upload.
6. Before the first new-format upload, the lane records the immutable legacy-code cutover marker. The phone and Wear bundles go to `internal` and `wear:internal`. Production promotion remains manual in Google Play Console. A successful upload records the unchanged source SHA and planned identity in its immutable release ref.

Both release operations omit `changesNotSentForReview` when the selected Play
track is `internal`, and disable Fastlane's review-setting fallback. Play handles
review automatically on these tracks; setting the parameter to `false` still
sends it and is rejected. Local uploads to other tracks retain their configured
review settings. Store releases still include listing metadata and screenshots.

Google Play can also submit changes already staged in Play Console when an API
edit commits. Resolve unrelated pending store changes before either release
operation or enabling the daily schedule; skipping listing uploads does not
isolate those staged changes. See Google's
[concurrency guidance](https://developers.google.com/android-publisher/concurrency-considerations).

`pnpm android:release:upload` runs the same planning, note generation, and upload
flow from a clean local `main` matching `origin/main`, with no
required arguments.
Notes generation and bundle building share the same selected source and saved
plan. Screenshots finish before either starts. If the build fails, the lane waits
for the notes process to finish within its existing budget before retaining the
attempt. Building an archive from a saved plan does not require release notes;
standalone release preflight and upload still validate both audiences' notes.
The read-only Fastlane `release_plan` lane accepts an `output_path` for its JSON
plan. It opens a temporary Play edit to inspect both artifact inventories and
aborts that edit before returning. It never uploads or commits a Play edit.
Each run checks live state; build numbers and store codes do not come from dates
or workflow IDs. Both new codes exceed every previously observed uploaded code.

### Daily Internal testing

The **Android Store Release** workflow also supports `operation=internal` and a
daily **7:00 AM Pacific** schedule. The schedule uses `America/Los_Angeles`, so
the local time stays the same through daylight saving changes. Scheduled runs
select the latest `main` commit when triggered and preserve that source through
the release. Manual and scheduled uploads share the `android-release` concurrency
group with ordinary store releases.

Internal distributions retain the same live version planning, generated phone
and Wear notes, signing, artifact validation, atomic upload, and immutable
source-ref recording. They publish to `internal` and `wear:internal`, then upload
the exact same signed phone and Wear AABs to Firebase App Distribution. They skip
screenshot capture and its emulator/image tooling, and leave the store listing
metadata and images unchanged. Production promotion remains manual.

To configure unattended runs:

1. Create the `android-internal` GitHub environment, restrict deployment to
   `main`, and allow unattended jobs without required reviewers or wait timers.
2. Make `GH_APP_PRIVATE_KEY`, `MATCH_PASSWORD`, `OPENAI_API_KEY`,
   `GOOGLE_PLAY_JSON_KEY_DATA`, and `FIREBASE_APP_DISTRIBUTION_JSON_KEY_DATA`
   available to that environment through environment,
   repository, or organization secrets. Use the same signing identity and Google
   Play application as the ordinary store release.
3. Configure the Google Play Internal testing audience for the app in Play
   Console. Enable Firebase App Distribution for the same Android package, link
   it to Google Play, accept Internal App Sharing terms, and register Firebase's
   Internal App Sharing certificate in Play's Android developer verification.
   The Firebase AAB integration must report `INTEGRATED`.
4. Create a Firebase tester group and its self-service invitation link. Set
   `FIREBASE_APP_ID` and `FIREBASE_TESTER_GROUPS` (comma-separated group aliases)
   consistently in the workflow and local environment. The workflow uses the
   existing OpenClaw app and `android-daily` group. The Firebase JSON key belongs
   to a dedicated service account with `roles/firebaseappdistro.admin` on the
   Firebase project. No Firebase SDK or configuration file is needed in the app.
5. From `main`, run **Android Store Release** with `operation=internal` and verify
   that the phone and Wear builds reach both their Internal testing tracks and
   the Firebase group.
6. Set the repository variable `ANDROID_INTERNAL_ENABLED=true` to enable daily
   runs. Set it to `false` to pause them. Manual `internal` runs do not depend on
   this flag.

The local equivalent, from a clean `main` matching `origin/main`, is:

```bash
# Inject FIREBASE_APP_DISTRIBUTION_JSON_KEY_DATA from the secret manager,
# alongside the existing Play, signing, and release-note credentials.
export FIREBASE_APP_ID="1:627614795142:android:3daa833ca787ca67959807"
export FIREBASE_TESTER_GROUPS="android-daily"
pnpm android:release:upload -- --destination internal
```

Omitting `--destination` keeps the ordinary `play-store` path, including
screenshots and listing updates. Both paths retain the saved plan, notes, and
signed artifacts for the same failure investigation and recovery process.

### Firebase distribution and recovery

Internal runs check Firebase credentials, AAB integration, and group access before
building or uploading to Play. Preflight connections close before the build;
publishing opens fresh connections afterward. Authentication and read-only checks
retry transient connection failures, HTTP 408/429, and temporary server errors up
to four total attempts with exponential backoff and jitter. Reads have a 30-second
attempt timeout and a two-minute total budget, including any `Retry-After` delay.
Permanent errors, including HTTP 401/403, fail immediately. Retry diagnostics show
only the operation, safe error code or HTTP status, and attempt count.

Uploads, release-note writes, and notification requests are not automatically
retried; their existing recovery receipts preserve any uncertain outcome.
Once the atomic Play upload and source-ref record succeed, Firebase receives the
retained signed AABs, checked against their SHA-256
sidecars. Wear is uploaded and distributed first; Phone follows after Wear
finishes so Phone appears first in Firebase's default latest-release ordering.
Notes identify **Phone** and **Wear OS — watch only**. Each successful group
distribution sends Firebase's new-build email notification. Share the group's
invitation URL for self-service enrollment; the release command does not manage
membership or create invitation links.

Firebase serves AAB installs through Google Play Internal App Sharing, which uses
a test signing certificate. The original Play Internal testing builds remain
eligible for manual production promotion. Test phone/watch communication using
the same distribution channel on both devices because Wear's Data Layer requires
matching signatures. Firebase is a tester delivery channel, not a production
promotion source.

A Firebase failure leaves the successful Play upload in place and fails the run.
Keep both Actions artifacts: `android-release-recovery-<run>-<attempt>` contains
`android-plan.json`, `release-notes.json`, and `firebase-result.json`;
`android-release-artifacts-<run>-<attempt>` contains the signed AABs and SHA-256
sidecars. For local recovery, place the JSON files in one recovery directory and
the AABs and sidecars directly in its `artifacts/` subdirectory.

After inspecting the failure, run the shared Firebase-only recovery command with
the original Firebase app/group settings and JSON credential:

```bash
node scripts/mobile-release.mjs firebase --platform android \
  --recovery-dir /path/to/android-release-recovery
```

This command verifies the existing Play source ref and retained artifact hashes.
It does not plan a version, generate notes, build, upload to Play, or promote to
production. The receipt binds the original plan, notes, app, groups, and artifacts;
completed distributions are skipped. An interrupted upload resumes its recorded
operation, or reuploads only the exact same bytes using Firebase's binary deduplication.
Known rejected notification requests can be retried. A `distribution-pending`
state means notification delivery is uncertain: recovery stops instead of sending
another email. Inspect that release and its group in Firebase before a maintainer
reconciles the receipt; never delete the receipt to force a replay.

Concurrent recovery from one directory is refused. If a killed local process
leaves `firebase-result.json.lock`, verify that publisher has stopped before
removing only that stale lock. Use one recovery directory and one publisher per
release; copying a receipt does not coordinate separate publishers. Keep the
original failure and recovery artifacts until both destinations are confirmed.

### Gateway APK publication and upload recovery

Current source has no Android version manifest, so normal Gateway publication
skips Android. The legacy pin-eligibility path remains for old-tag recovery;
the **Android APK Artifact Publish** workflow retains its existing qualification,
protected approval, signing, and verification requirements. Local APK builds
remain available. Builds without a legacy manifest
calculate their version and code from the root package version at build time.

For legacy releases, the separate workflow attaches the signed third-party APK,
checksum manifest, and GitHub provenance; it may finish after the GitHub release
becomes public. A correction with its own package version needs a higher
`versionCode` than the preceding APK. A same-commit fallback correction reuses
the base release's verified APK and adds provenance for the correction tag.

If `pnpm android:release:upload` fails, stop at that failure. Do not continue by
uploading archived artifacts through `pnpm android:release:archive`,
`pnpm android:release:metadata`, direct Fastlane lanes, Gradle release artifacts,
Google Play API mutation commands, or Play Console mutation commands. Fix the
failing release-lane step and inspect the store outcome before retrying. Keep the
saved plan, notes, and exact AABs when investigating a failed or uncertain upload.
Agent-driven recovery requires explicit maintainer direction after reporting the
failure; do not automatically rerun the upload or record its ref.

Store and Internal releases build only the phone and Wear AABs. Local
`pnpm android:release:archive` also builds the third-party APK for source-build
validation. **Android APK Artifact Publish** retains the third-party APK
publication capability for legacy recovery, independently of the current Play
release flow.

## Release SHA tracking

Successful Play build uploads create a non-tag Git ref that records the source
commit for the uploaded store build:

```text
refs/openclaw/mobile-releases/android/v2/<G>/<R>/<buildNumber>/<phoneCode>-<wearCode>
```

Example:

```text
refs/openclaw/mobile-releases/android/v2/2026.9.4/0/1/2026090452-2026090453
```

These refs are intentionally outside `refs/tags/*` and `refs/heads/*`. They do
not appear on GitHub release or tag pages, and they do not participate in the
core OpenClaw release machinery.

Before the first new-format upload, the lane creates one marker:

```text
refs/openclaw/mobile-releases/android/cutover-v2/<legacyMaxCode>
```

The marker records the highest legacy uploaded code, or `0` if there are no
uploads, at the first preparation's source SHA. It remains valid after an
abandoned upload and does not prove that an upload succeeded. Codes above the
cutover require a v2 source ref; their numeric shape must never be decoded as a
legacy date. Existing `android/<versionName>-<versionCode>` refs remain unchanged.

`pnpm android:release:upload` checks the success ref before uploading and records
it only after the atomic phone and Wear Play edit commits. Both kinds of ref
point to existing source commits; they create no commits or PRs. Existing refs
are immutable: the same ref at the same SHA is accepted, while a different SHA
fails. `GOOGLE_PLAY_VALIDATE_ONLY=1` does not record an uploaded-build ref.

Source-ref reads and writes tolerate recognized transient Git failures, including
GitHub's workflow-check timeout, with up to four attempts and waits of 5, 10, and
20 seconds. Every push is reconciled against the remote ref before another
attempt; an unreadable remote never authorizes another push. Authentication
failures and conflicting source SHAs stop the release. These retries do not
repeat the build or upload.

For release-note generation, each public phone or Wear code resolves through its
v2 ref. Legacy Wear codes resolve to their paired phone ref by subtracting `50`.
Phone and Wear may have different public baselines. If a historical public
build lacks its ref, preparation stops and names the missing ref. A maintainer
must verify that build's actual source SHA against the store and release evidence
before seeding that one historical mapping with `pnpm mobile:release:record`.
Do not infer the source from the latest internal upload. When a form factor has
no public release, generated notes summarize capabilities supported by the
selected source instead.

For each audience, the shared generator shortlists up to ten changed files from
a compact inventory and commit subjects, then drafts highlights from focused
endpoint diffs. Current source and Play flavor configuration check availability.
A separate factual review can request one correction. Each stage reports
progress, with at most five model stages per audience. Each stage permits one SDK
retry for a transient connection, timeout, or retryable API failure, including
backoff within the unchanged five-minute budget for the complete generation.
Exhausted budgets or unapproved notes stop preparation before upload. Retrying a
saved, valid artifact reuses its exact text without another model call.

If Play accepted an upload but recording its v2 ref failed, the next run stops on
the unmapped codes. Preserve `android-plan.json`, the notes, and both uploaded
AABs. Inspect the exact AAB codes and SHA256 hashes against Play's bundle records
and verify the saved source identity. After explicit recovery authorization,
record only the missing ref from the verified plan:

```bash
node --import tsx scripts/mobile-release-ref.ts record \
  --platform android --plan /absolute/path/to/recovery/android-plan.json \
  --root /absolute/path/to/repository
```

This command does not upload artifacts. Do not use it to bless a manual fallback
upload, rebuild different AABs as evidence, or bypass a failed release step.

## Archive a saved store release

The workflow retains `android-plan.json` and `release-notes.json` for 30 days.
Keep both the plan and notes when you need to build that
store version again; the root package version alone does not identify a store
revision or its phone and Wear codes.

From a clean checkout of the plan's `sourceSha`, with the usual archive toolchain
and signing assets available, run:

```bash
OPENCLAW_ANDROID_RELEASE_PLAN=/absolute/path/to/recovery/android-plan.json \
OPENCLAW_MOBILE_RELEASE_NOTES=/absolute/path/to/recovery/release-notes.json \
pnpm android:release:archive
```

This builds with the saved version and phone/Wear codes without querying Play
for another pair or uploading artifacts. It refuses a plan for a different
source commit. Without `OPENCLAW_ANDROID_RELEASE_PLAN`, the archive command uses
defaults derived from the root package version. The successful release ref also
records the source commit and encodes the Gateway version, revision, build number,
and both native codes.

## Signing model

`apps/android/Config/ReleaseSigning.json` pins the Android signing assets in the shared private `apps-signing` repo. The Android pipeline uses the same `MATCH_PASSWORD` release-owner secret as iOS, but the Android files are managed by `scripts/android-release-signing.mjs` instead of Fastlane `match`.

`sync:pull` decrypts the Play upload keystore and Gradle signing properties into `apps/android/build/release-signing/`. That directory is gitignored, and Fastlane exports the materialized values as Gradle project properties for the current release command.

If `MATCH_PASSWORD` is not set, the existing manual Gradle-property signing path still works: provide `OPENCLAW_ANDROID_STORE_FILE`, `OPENCLAW_ANDROID_STORE_PASSWORD`, `OPENCLAW_ANDROID_KEY_ALIAS`, and `OPENCLAW_ANDROID_KEY_PASSWORD` through your local Gradle user properties before running release tasks.

Agent-driven releases must not use those lower-level signing and upload surfaces
to bypass a failed `pnpm android:release:upload` attempt. Report the failing
step and wait for maintainer direction instead.
