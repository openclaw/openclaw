# OpenClaw iOS

OpenClaw iOS is the officially released iPhone app. It connects to an OpenClaw Gateway as a `role: node` for chat, voice, approvals, sharing, and device-aware automation.

## Distribution Status

- Public distribution: App Store.
- App Store Connect uploads use the App Store release Fastlane path.
- Local/manual deploy from source via Xcode remains the default development path for app development.

## Support Notes

- UI and onboarding changes ship through normal app releases.
- The native agent picker, agent list, and chat toolbar show configured agent images. Missing or unreadable images fall back to the agent's emoji or initials. Images use bounded inline data or authenticated Gateway avatar routes.
- Upgrade migrations support data written by releases shipped on or after July 1, 2026. Earlier UserDefaults gateway locations are no longer imported; reconnect from Gateway settings if needed. Push registrations without a relay profile are refreshed through normal registration.
- Connections use the current `openclaw-ios` client identity without pre-rename retries or undocumented legacy client-ID overrides. Talk credentials come from the Gateway's configuration; local provider keys whose writer retired before July are no longer read.
- Some node commands require foreground access because of iOS platform limits.
- Embedded Settings can answer HTTP Basic authentication challenges using the Gateway's configured `Authorization: Basic ...` custom header. Credentials stay in native code and are supplied only to the same HTTPS origin, including its resource and WebSocket requests. Other custom header schemes and the Desktop/Terminal browser SSO flows are unchanged.
- Permissions, background behavior, and push delivery are documented below so release and support checks stay explicit.

## Adaptive Navigation

Onboarding names the device from its iOS device idiom, so an iPad keeps iPad wording even in a narrow window.

- Navigation uses the root view's available width and size classes, not the device type or orientation. Regular width and height with at least 800pt available default to a persistent sidebar (300pt sidebar plus at least 500pt detail), including expanded iPhone Duo windows. Compact space and accessibility text sizes use a drawer. The sidebar grows only to 320pt.
- Hiding the persistent sidebar is remembered while the window narrows and widens. Entering a compact window closes the drawer; keyboard appearance does not change navigation mode.
- An opened widget, code block, JSON or diagram follows the same space rules. Beside a persistent sidebar's space it takes half the window next to the chat; the sidebar steps aside unless sidebar, chat and artifact each stay readable. In a drawer layout a widget covers the window and the others open in a sheet. The live page moves between its row, the pane and the cover without reloading. Narrowing the window mid-message keeps the chat in front.
- Where the system places toolbar items in a vertical bar, as on the closed iPhone Duo, the drawer fills the window beside that bar.
- The detail view stays mounted across navigation layout changes. In regular width and height, native Chat messages, composer, and progress content use a centered column capped at 760pt within the remaining detail space. Assistant answers, including streaming output, use this shared column instead of a nested 560pt cap. Detail-pane margins grow from 12pt to 24pt with available width. Compact space, including narrow iPad windows, uses compact chat spacing. User bubbles retain their 560pt maximum.

## Talk microphone mute

During Talk, use the microphone button in the Talk activity strip to mute or
unmute input without ending the call, canceling submitted work, or stopping
reply audio. The crossed-out microphone uses the composer's symbol size and
weight, with a 44-point tap target: gray while input is on, orange while muted.
While Talk is active, the composer's dictation/voice-note microphone is hidden;
it returns when Talk ends. The mute button stays in the Talk activity strip.
A muted label and VoiceOver state identify when input is off. An idle muted
realtime session shows "Connected (Realtime)" instead of "Listening (Realtime)";
working, speaking, connection, and error statuses remain visible.
The choice survives Talk restarts until you unmute or restart the app;
standalone push-to-talk remains available after ending Talk.

Native Talk stops audio input immediately and lets already-captured speech finish
transcription before submitting it. If recognition errors or does not finish within
two seconds, it submits the latest partial transcript. A quick unmute takes effect
when that pending native turn finishes. Ending Talk discards pending recognition.
Realtime relay sends silence, and WebRTC disables only the outgoing audio
track. Realtime capture stays open, so the iOS microphone indicator may remain
visible while muted.

## Exact Xcode Manual Deploy Flow

1. Prereqs:
   - Xcode 27.1 or newer with the iOS and watchOS SDKs
   - `pnpm`
   - `xcodegen`
   - The pinned [Watch Rust toolchain](#watch-companion-build-requirements)
   - Apple Development signing set up in Xcode
2. From repo root:

```bash
pnpm install
pnpm ios:open
```

3. In Xcode:
   - Scheme: `OpenClaw`
   - Destination: connected iPhone (recommended for real behavior)
   - Build configuration: `Debug`
   - Run (`Product` -> `Run`)
4. If signing fails on a personal team:
   - Use unique local bundle IDs via `apps/ios/LocalSigning.xcconfig`.
   - Start from `apps/ios/LocalSigning.xcconfig.example`.

Generate without opening Xcode:

```bash
pnpm ios:gen
```

### Watch companion build requirements

The normal `OpenClaw` iPhone scheme embeds the Watch app, so even an iPhone-only
build compiles the native Watch WebRTC library. Install the official
[rustup toolchain manager](https://rustup.rs/), then install the pinned compiler
and standard-library sources:

```bash
rustup toolchain install nightly-2026-10-02 --profile minimal --component rust-src
```

Both `rustup` and the rustup-managed `cargo` shim must be on the build's `PATH`.
If you installed rustup through Homebrew, add its shim directory before running
a command-line build such as `pnpm ios:build`:

```bash
export PATH="$(brew --prefix rustup)/bin:$PATH"
```

On Apple Silicon with the default Homebrew prefix, this directory is
`/opt/homebrew/opt/rustup/bin`. Having `rustup` in `/opt/homebrew/bin` does not
mean `cargo` is available. The Watch build phase adds `$HOME/.cargo/bin`,
`/opt/homebrew/bin`, and `/usr/local/bin`, but not Homebrew's rustup shim directory.
For GUI-launched Xcode builds, include that directory in the build
phase's `PATH`; exporting it in a terminal alone does not configure Xcode.
Verify the pinned Cargo is reachable from the build environment:

```bash
cargo +nightly-2026-10-02 --version
```

`apps/shared/OpenClawWatchRTC/build.sh` uses that exact toolchain with
`cargo --locked` and `-Z build-std`; it never installs a toolchain or changes the
global default. Select Xcode through its command-line-tool setting or
`DEVELOPER_DIR`. The Watch device and simulator slices were verified with the
watchOS 27 SDK; the app's deployment target remains watchOS 11. See the
[native Watch module README](../shared/OpenClawWatchRTC/README.md) for supported
architectures, build output locations, and dependency notices.

Run app tests on a simulator from the repo root with `pnpm ios:test`. With no
arguments it runs the `OpenClaw` scheme (`OpenClawTests` and
`OpenClawLogicTests`). Pass suite names (`pnpm ios:test TalkModeManagerTests`)
or `Target/Suite[/test]` selectors to run fewer; a name that matches no test
fails the run. `OpenClawUITests` selectors run through their own scheme. Set
`IOS_SIM` to a simulator name or UDID to choose the device. The command prints
failures and counts; the full log and `.xcresult` stay in
`apps/ios/build/TestResults`.

The **iOS Release E2E** workflow's manual `capability_fidelity` option runs one fresh
stock/SimSlim pair through `OpenClawUITests/SimulatorCapabilityFidelityUITests`.
It checks a satisfied network path and an owned loopback response, then actual
Notification Center delivery and exact-request removal in the foreground app,
preserving a separate delivered notification and a pending probe request.
The UI tests launch the app with isolated fixture data and observe a Debug-only
probe; they do not grant permissions or dismiss permission prompts. Notification permission
is provisional, so this does not qualify alerts, sounds, Health, StoreKit, or
paired Watch behavior. The workflow owns and deletes both simulators; do not run
the opt-in suite against a daily-use simulator. Its proof is functional evidence,
not a performance comparison or release UI qualification.
Simulator boot/readiness and cleanup remain required. CPU-idle admission belongs
to the timing runs; this functional card can run while the host is busy.
The capability card owns a loopback mock and does not install or start a Gateway.
Cold notification-service admission allows up to 60 seconds for the initial
settings read and requires an undecided permission state. Authorization and each
delivery/removal operation retain their 10-second limits. The notification UI
test allows 160 seconds to observe the complete sequence. The manual workflow
counts setup against a 75-minute execution budget from its first step, leaving
headroom within the 90-minute job for cancellation, owned cleanup and upload.
Setup steps are individually bounded; their combined capability-mode limits are
under 70 minutes, so a stalled installer cannot consume the finalization window.

Run `OpenClawWatchTests` through the `OpenClawWatchApp` scheme for configuration,
call lifecycle, and native codec coverage. These tests and signed simulator
builds do not prove a real Watch microphone/speaker route, background audio,
wrist-down behavior, Wi-Fi/cellular handoff, or multi-hour battery endurance.
A native macOS provider roundtrip is interoperability evidence, not Watch
hardware proof. Validate those behaviors separately through a physical Watch's
normal **Enable Standalone Voice → Talk on Watch → Start** flow; see
[Watch setup and limits](https://docs.openclaw.ai/platforms/ios#standalone-voice).

### Apple Watch face assets

`Resources/WatchFaces/X-Large.watchface` is the unmodified red X-Large face
exported from Apple's Watch app with the middle slot off. Its matching preview
is `X-Large.png`. On development builds, add **OpenClaw → Lobster** on the
watch after import. A development complication has no valid App Store ID.

For a preset with the complication already assigned, install a TestFlight or
App Store build on a paired iPhone and Watch. Configure the middle slot, share
from the iPhone Watch app without personal data, and save Apple's original file
and matching preview as `X-Large-Lobster.watchface` and `X-Large-Lobster.png`
in the same folder. Only the distribution bundle ID selects this pair. Supply
the [Apple Design Resources](https://developer.apple.com/design/resources/)
glyph as the `AddAppleWatchFace` image set in the iOS app's asset catalog.
Do not edit the archive or substitute a development bundle ID.

Verify the [Watch face import](https://developer.apple.com/documentation/clockkit/sharing-an-apple-watch-face)
from **Settings → Accessories → Apple Watch** on a second paired device.
Confirm the face in the system sheet, then cold-launch Talk from the middle
slot. Installing the face alone must not start a call.

## Share extension UI qualification

Use a dedicated, task-owned simulator with sample Photos and a deliberately
selected isolated session. Never use an operator Gateway or daily-use simulator.
`OPENCLAW_IOS_SHARE_PROOF` is test-only: unset skips the three integration tests,
`wire` or `gateway` selects that mode, and an unrecognized value fails. The other
recognized mode skips; the ordinary unpaired test skips while the flag is set.

Prepare owned copies of the fixtures and Gateway recipe from the
[qualification artifacts](https://github.com/openclaw/openclaw/pull/191514#issuecomment-6596234392),
recording any checkout/hold-path adaptations and hashes. For `wire`, start
`node share-wire-fixture.cjs` on `127.0.0.1:19876` and manually prepare the Share
relay for that fixture. For `gateway`, start `node share-provider-fixture.cjs` and
the isolated production Gateway, then manually prepare its Share relay/session.
Manage any held-provider release separately; dismissal is not agent completion.

The opt-in expresses intent only: tests neither provision services nor verify or
retarget saved relay/session settings. Keep the chosen isolated session intact.
Misconfigured manual setup can fail the tests; missing wire service retains the
original request/HTTP failure assertions. Run the selected mode with:

```bash
export TEST_RUNNER_OPENCLAW_IOS_SHARE_PROOF=wire # or gateway
xcodebuild -project apps/ios/OpenClaw.xcodeproj -scheme OpenClawUITests \
  -destination "platform=iOS Simulator,id=${SHARE_PROOF_SIMULATOR:?}" \
  -testLanguage en -testRegion US -parallel-testing-enabled NO \
  -only-testing:OpenClawUITests/ShareExtensionUITests test
```

Without the flag, run the unpaired case only on an unpaired simulator. Stop only
owned services and release only task-owned simulator resources afterward.

## App Store Release Flow

Prereqs:

- Xcode 27.1 or newer
- `pnpm`
- `xcodegen`
- The pinned [Watch Rust toolchain](#watch-companion-build-requirements)
- Ruby 4.0.7 and Bundler 4.0.23 (`fastlane` is installed from `apps/ios/Gemfile.lock`)
- Apple account signed into Xcode for the official OpenClaw team (`FWJYW4S8P8`)
- Fastlane Apple Developer Portal session for the official OpenClaw team when creating bundle IDs or enabling services
- Release-owner access to the encrypted signing repo password (`MATCH_PASSWORD`)
- App Store Connect app already created for `ai.openclawfoundation.app`
- App Store Connect API key set up in Keychain via `scripts/ios-app-store-connect-keychain-setup.sh` when auto-resolving a build number or uploading to App Store Connect

Release behavior:

- Local development uses the official `ai.openclawfoundation.app*` bundle IDs when the OpenClaw team is available, and unique `ai.openclawfoundation.app.test.*` bundle IDs only for other development teams.
- App Store release uses official `ai.openclawfoundation.app*` bundle IDs through a temporary generated xcconfig in `apps/ios/build/AppStoreRelease.xcconfig`.
- App Store release uses manual `Apple Distribution` signing with profile names pinned in `apps/ios/Config/AppStoreSigning.json`.
- Fastlane owns one-time Developer Portal setup, encrypted `match` signing sync to the repo/branch pinned in `apps/ios/Config/AppStoreSigning.json`, and release handling.
- App Store release also switches the app to `OpenClawPushMode=appStore`, which derives relay transport, official distribution, the official production relay, production APNs, production relay profile, `appleStrict` proof, and the App-Attest-capable entitlement file.
- `pnpm ios:release:upload` generates reviewed notes and App Store screenshots, archives and validates the IPA, stages screenshots and the rendered `apps/ios/APP-REVIEW-NOTES-APPLE.md` attachment, uploads the IPA, waits for Apple processing, then stages the saved notes and selects the build.
- Agent-driven App Store uploads must use `pnpm ios:release:upload` as the only release path. If that command fails, stop and fix the failing screenshot, metadata, archive, validation, or upload step before trying again.
- Do not treat `pnpm ios:release:archive`, `asc builds upload`, `asc release stage`, `asc publish appstore`, direct Fastlane lanes, or App Store Connect mutation commands as fallback upload paths after `pnpm ios:release:upload` fails.
- The release archive is validated before upload by inspecting the exported IPA's signed entitlements, embedded App Store profile, and push mode. The upload fails if the IPA is not an App Store production relay build.
- App Review submission is manual in App Store Connect. The release lane uploads a build, public metadata, and the App Review PDF attachment, but it does not submit for review or upload the App Store Connect `Notes` field.
- Before submitting a HealthKit-enabled build, the release owner must update the public privacy policy and App Store Connect privacy details for the Health & Fitness aggregates shared with the user's configured AI provider.
- The release flow does not modify `apps/ios/.local-signing.xcconfig` or `apps/ios/LocalSigning.xcconfig`.
- Release uploads derive the gateway from root `package.json` and the App Store revision/build from live App Store Connect state.
- `apps/ios/CHANGELOG.md` remains historical documentation; store notes come from the saved Git-history artifact.
- The gateway version must use CalVer like `2026.7.2`.
- Gateway `2026.7.2`, App Store revision `1` becomes:
  - `CFBundleShortVersionString = 2026.7.21`
  - `CFBundleVersion = next App Store Connect build number for 2026.7.21`
- Each App Store version has its own build sequence beginning at `1`.
- Local defaults and release planning derive the gateway from root `package.json`; App Store Connect versions and build uploads determine the release revision and build.
- See `apps/ios/VERSIONING.md` for the full workflow.

Relay behavior for App Store builds:

- App Store release builds use the official hosted relay at `https://ios-push-relay.openclaw.ai`.
- App Store release builds reject custom relay URL overrides. Future self-hosted relay support should use a separate explicit release path, not the public App Store build lane.

Signing setup commands:

```bash
pnpm ios:release:signing:plan
pnpm ios:release:signing:check
pnpm ios:release:signing:setup
MATCH_PASSWORD=... pnpm ios:release:signing:sync:push
MATCH_PASSWORD=... pnpm ios:release:signing:sync:pull
```

Release-owner secrets:

- App Store Connect API auth uses Keychain for private key material plus non-secret `apps/ios/fastlane/.env` variables.
- The encrypted signing repo password lives outside this repo in the release-owner vault and is exposed locally as `MATCH_PASSWORD`.
- The share sheet requires the Apple Developer App Group in `apps/ios/Config/AppStoreSigning.json` to be associated with both the app and share-extension bundle IDs before App Store profiles are regenerated.
- Relay registration requires the App Attest capability on the main app ID before App Store profiles are regenerated.
- Apple Distribution private keys, certificates, provisioning profiles, and decrypted signing sync output stay under `apps/ios/build/` or Keychain and are gitignored.
- Rotating release signing means refreshing Fastlane `match` assets and pushing a fresh encrypted sync state.

Prepare the generated release xcconfig/project without archiving:

```bash
pnpm ios:release:prepare -- --version 2026.7.2 --revision 1 --build-number 3
```

Archive without upload:

```bash
pnpm ios:release:archive -- --version 2026.7.2 --revision 1
```

This command is for local archive validation only. It is not a fallback upload
path after `pnpm ios:release:upload` fails.

Run **iOS Store Release** in GitHub Actions from `main`, with no input parameters, or
run the same entry point from a clean local `main` matching `origin/main`:

```bash
pnpm ios:release:upload
```

GitHub first qualifies pairing and chat in a separate job. Signing and upload
then use a fresh checkout of the same commit, so qualification build outputs
cannot dirty the release source.

The qualification proof includes Gateway process and host resource snapshots around
simulator boot and elapsed setup RPC authentication, dispatch, and response timings.
The setup-code request has a 60-second deadline; a request still pending after 10 seconds
captures one bounded process sample, a read-only worker/queue snapshot, and classified
Gateway events. Setup failures also capture this evidence, and cleanup failures identify
the fixture owner. Diagnostic capture finishes before fixture cleanup and does not
change the setup result. The artifact excludes raw logs, command arguments, paths,
and pairing credentials.

The entry point freezes the live App Store plan and unchanged source SHA,
generates reviewed release notes from changes since the latest public build,
and saves the text as a release artifact. After upload and Apple processing, it
stages those notes and selects the exact build for manual App Review submission.
It does not create commits or metadata PRs. Notes generation requires
`OPENAI_API_KEY`; see [release notes](VERSIONING.md#release-notes).

## Maintainer Quick Release Checklist

Use this when a clone is missing local iOS release setup and you want the shortest path to an App Store Connect upload.

1. Confirm Fastlane auth is set up:

```bash
cd apps/ios
BUNDLE_GEMFILE="$PWD/Gemfile" bundle _4.0.23_ exec fastlane ios auth_check
```

2. If auth is missing, bootstrap it once on this Mac:

```bash
scripts/ios-app-store-connect-keychain-setup.sh \
  --key-path /absolute/path/to/AuthKey_XXXXXXXXXX.p8 \
  --issuer-id YOUR_ISSUER_ID \
  --write-env
```

This should create `apps/ios/fastlane/.env` with non-secret App Store Connect variables while the private key stays in Keychain.

3. Confirm the App Store Connect app and Apple Developer identifiers/capabilities exist for:
   - `ai.openclawfoundation.app`
   - `ai.openclawfoundation.app.share`
   - `ai.openclawfoundation.app.activitywidget`
   - `ai.openclawfoundation.app.watchkitapp`

   The main app and share extension must both be associated with the App Group pinned in `apps/ios/Config/AppStoreSigning.json`. The main app must also have App Attest enabled.

   Use `pnpm ios:release:signing:setup` for the initial portal setup, then `MATCH_PASSWORD=... pnpm ios:release:signing:sync:push` to publish encrypted Fastlane match assets to the shared private repo.

4. Inspect the plan if needed, then release:

```bash
pnpm ios:release:plan -- --json
pnpm ios:release:upload
```

If processing succeeds but notes or build selection fails, use
[staging recovery](VERSIONING.md#staging-recovery) with the saved artifacts.
Do not upload another build to retry staging.

## iOS Versioning Workflow

- Release gateway and local default version: root `package.json`.
- App Store revision and build: App Store Connect plan calculated from the current release state.
- Store release notes: reviewed `release-notes.json` artifact from Git history.
- Historical human-maintained notes: `apps/ios/CHANGELOG.md`.
- Generated local artifacts: `apps/ios/build/Version.xcconfig`,
  `apps/ios/build/AppStoreRelease.xcconfig`, and `apps/ios/SwiftSources.input.xcfilelist`.

Inspect versioning without uploading:

```bash
pnpm ios:version
pnpm ios:version:check
pnpm ios:release:plan -- --json
```

Land the app changes, then run `pnpm ios:release:upload`. No changelog cut is
required. Failed, processing, and complete Apple-visible uploads all advance
the next numeric build. After App Store distribution, the planner allocates the
next revision automatically.

See `apps/ios/VERSIONING.md` for the detailed spec.

## APNs Expectations For Local/Manual Builds

- The app calls `registerForRemoteNotifications()` at launch.
- `apps/ios/Sources/OpenClaw.entitlements` derives `aps-environment` from the active build configuration/signing override.
- App Attest relay builds use `apps/ios/Sources/OpenClawAppAttest.entitlements`; local/direct builds do not require App Attest provisioning.
- APNs token registration to gateway happens only after gateway connection (`push.apns.register`).
- Local/manual Debug builds default to `OpenClawPushMode=localSandbox`, direct APNs registration, and a development `aps-environment` entitlement. Local/manual Release builds default to `OpenClawPushMode=localProduction` and direct production APNs registration.
- Your selected team/profile must support Push Notifications for the app bundle ID you are signing.
- If push capability or provisioning is wrong, APNs registration fails at runtime (check Xcode logs for `APNs registration failed`).
- The gateway host also needs direct APNs auth configured separately with `OPENCLAW_APNS_TEAM_ID`, `OPENCLAW_APNS_KEY_ID`, and either `OPENCLAW_APNS_PRIVATE_KEY_P8` or `OPENCLAW_APNS_PRIVATE_KEY_PATH`.
- Recommended gateway-host storage for the APNs `.p8` file is `~/.openclaw/credentials/apns/AuthKey_<KEYID>.p8` with restrictive permissions, then point `OPENCLAW_APNS_PRIVATE_KEY_PATH` at that file.
- `apps/ios/fastlane/.env` only covers App Store Connect / Fastlane auth; it does not provide gateway APNs credentials for local direct-push testing.
- Debug builds default to sandbox APNs through `OpenClawPushMode=localSandbox`; Release builds default to production APNs through `OpenClawPushMode=localProduction`.

## APNs Expectations For Official Builds

- Official App Store builds register with the external push relay before they publish `push.apns.register` to the gateway.
- The gateway registration for relay mode contains an opaque relay handle, a registration-scoped send grant, relay origin metadata, and installation metadata instead of the raw APNs token.
- The relay registration is bound to the gateway identity fetched from `gateway.identity.get`, so another gateway cannot reuse that stored registration.
- The app persists the relay handle metadata locally so reconnects can republish the gateway registration without re-registering on every connect.
- If the relay base URL changes in a later build, the app refreshes the relay registration instead of reusing the old relay origin.
- App Store release mode uses the internal `production` relay profile, production APNs, App Attest, and a StoreKit app transaction JWS during registration.
- Gateway-side relay sending is configured through `gateway.push.apns.relay.baseUrl` in `openclaw.json`. `OPENCLAW_APNS_RELAY_BASE_URL` remains a temporary env override only.

## Official Build Relay Trust Model

- `iOS -> gateway`
  - The app must pair with the gateway and establish both node and operator sessions.
  - The operator session is used to fetch `gateway.identity.get`.
- `iOS -> relay`
  - The app registers with the relay over HTTPS using App Attest plus a StoreKit app transaction JWS.
  - The relay requires the official App Store distribution path, which is why local
    Xcode/dev installs cannot use the hosted relay.
- `gateway delegation`
  - The app includes the gateway identity in relay registration.
  - The relay returns a relay handle and registration-scoped send grant delegated to that gateway.
- `gateway -> relay`
  - The gateway signs relay send requests with its own device identity.
  - The relay verifies both the delegated send grant and the gateway signature before it sends to
    APNs.
- `relay -> APNs`
  - Production APNs credentials and raw official-build APNs tokens stay in the relay deployment,
    not on the gateway.

This limits the hosted relay to genuine official OpenClaw builds and lets each
Gateway send pushes only to iOS devices paired with it.

## What Works Now (Concrete)

- Pairing via QR or setup code flow (`/pair qr` or `/pair`, then `/pair approve` in Telegram).
- Gateway connection via discovery or manual host/port with TLS fingerprint trust prompt.
- One Chat surface for text, realtime voice, dictation, and voice notes through the operator gateway session.
- Chat availability follows its operator connection independently of the device/node connection. Transient node failures remain available in Settings while chat is connected. Dismissed connection banners stay dismissed through identical retry failures; a changed problem or recovery resets dismissal. Authentication and pairing warnings remain visible.
- Two distinct Watch voice paths: iPhone-relayed **Talk to Claw**, and opt-in **Talk on Watch** with native UDP media and Gateway-owned agent/tool control. Physical-Watch voice and endurance validation remain separate from simulator coverage.
- iOS node commands in foreground: camera snap/clip, screen record, location, contacts, calendar, reminders, photos, motion, local notifications.
- Authenticated background `node.presence.alive` beacons that update gateway last-seen metadata when iOS wakes the app in the background (silent push, background refresh, significant location), without treating suspended sockets as connected.
- Connected nodes publish CPU count and memory immediately and every 60 seconds through `node.host.stats`, supplying the Control UI Devices meters. iOS reports neither load averages nor disk capacity (Apple's required-reason API policy does not allow sending disk-space values off-device). Reporting stops when the node route disconnects or changes, and iOS suspension can pause updates.
- Share extension deep-link forwarding into the connected gateway session.

## Computer Use Relationship

The iOS app is not a Codex Computer Use backend. Computer Use and `cua-driver mcp` are macOS desktop-control paths; iOS exposes device capabilities as OpenClaw node commands through the gateway. Agents can drive the iPhone camera, screen recorder, location, voice, and other node capabilities with `node.invoke`, subject to iOS foreground/background limits.

## Location Automation Use Case (Testing)

Use this for automation signals ("I moved", "I arrived", "I left"), not as a keep-awake mechanism.

- Product intent:
  - movement-aware automations driven by iOS location events
  - example: arrival/exit geofence, significant movement, visit detection
- Non-goal:
  - continuous GPS polling just to keep the app alive

Test path to include in QA runs:

1. Enable location permission in app:
   - set `Always` permission
   - verify background location capability is enabled in the build profile
2. Background the app and trigger movement:
   - walk/drive enough for a significant location update, or cross a configured geofence
3. Validate gateway side effects:
   - node reconnect/wake if needed
   - expected location/movement event arrives at gateway
   - automation trigger executes once (no duplicate storm)
4. Validate resource impact:
   - no sustained high thermal state
   - no excessive background battery drain over a short observation window

Pass criteria:

- movement events are delivered reliably enough for automation UX
- no location-driven reconnect spam loops
- app remains stable after repeated background/foreground transitions

## Known Issues / Limitations / Problems

- Foreground-first: iOS can suspend sockets in background; reconnect recovery is still being tuned.
- Background command limits are strict: `camera.*`, `screen.*`, and `talk.*` are blocked when backgrounded.
- Background location requires `Always` location permission.
- Pairing/auth errors intentionally pause reconnect loops until a human fixes auth/pairing state.
- Voice Wake and Talk contend for the same microphone; Talk suppresses wake capture while active.
- APNs reliability depends on local signing/provisioning/topic alignment.
- Expect rough UX edges and occasional reconnect churn during active development.

## Current In-Progress Workstream

Automatic wake/reconnect hardening:

- improve wake/resume behavior across scene transitions
- reduce dead-socket states after background -> foreground
- tighten node/operator session reconnect coordination
- reduce manual recovery steps after transient network failures

## Debugging Checklist

1. Confirm build/signing baseline:
   - regenerate project (`xcodegen generate`)
   - verify selected team + bundle IDs
2. In app `Settings -> Gateway`:
   - confirm status text, server, and remote address
   - verify whether status shows pairing/auth gating
3. If pairing is required:
   - run `/pair approve` from Telegram, then reconnect
4. If discovery is flaky:
   - enable `Discovery Debug Logs`
   - inspect `Settings -> Gateway -> Discovery Logs`
5. If network path is unclear:
   - switch to manual host/port + TLS in Gateway Advanced settings
6. In Xcode console, filter for subsystem/category signals:
   - `ai.openclawfoundation.app`
   - `GatewayDiag`
   - `APNs registration failed`
7. Validate background expectations:
   - repro in foreground first
   - then test background transitions and confirm reconnect on return
