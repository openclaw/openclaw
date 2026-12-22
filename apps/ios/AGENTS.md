# iOS app

## Build, test and prove

- Prove changes on the simulator with [iOS E2E](../../.agents/skills/ios-e2e/SKILL.md).
- Swift checks: `scripts/lint-swift.sh ios`; `scripts/format-swift.sh ios`. Changed non-Swift files (including TypeScript): `node scripts/run-format.mts --check --no-error-on-unmatched-pattern -- <files>`.
- Follow the [source-comment rule](../../AGENTS.md#design) for Swift. Preserve the translator context passed to `String(localized:comment:)`.
- String changes, including new-file reuse of `String(localized:)`: run `pnpm native:i18n:baseline`, then require `changed=false` from `pnpm native:i18n:verify`. Commit only `apps/.i18n/native-source.json`. Locale refresh owns generated translations.

## UI / Typography

- Style text at the control, not a distant parent. Use `OpenClawType` for iOS, `OpenClawChatTypography` for shared chat, `WatchClawType` for watch and `OpenClawActivityType` for Live Activities.
- Prefer explicit branded labels and placeholders. For secure overlays, name the field with `.accessibilityLabel(...)` and hide decorative text from accessibility.
- System fonts only for SF Symbol sizing or unavoidable platform exceptions. Explain each exception. For text changes run `apps/ios/Tests/OpenClawTypographyTests.swift`.

## Concurrency

- Unless the API guarantees the main queue, pass `@Sendable` callbacks to Apple and third parties. Use `{ @Sendable ... in }` or a `nonisolated` builder, then `Task { @MainActor in ... }`. Swift 6 traps on inherited actor isolation off queue.
- Use `PermissionRequestBridge` for OS prompts. Check the request is still current and start the callback API synchronously on the main actor. Apple’s async APIs can leave the actor between the check and the prompt. Resume once, even on cancellation.

## Secrets

- Hold input in `@State` until saved. Store secrets, including setup codes, only in `GenericPasswordKeychainStore` or OpenClawKit's protected device credential store. Never use `UserDefaults`, `@AppStorage`, `@SceneStorage` or plain files.

## Licenses Screen

- On dependency changes, audit `apps/ios/Resources/Licenses/`. Include third parties only. Use one UTF-8 `.txt` per dependency (`WebRTC.txt`). Show verbatim monospace text offline in Settings → About and through the native bridge on Dashboard → This iPhone/This iPad.
- Changes to `apps/ios/Sources/Fonts/`: record each bundled file's immutable source URL and SHA-256 in `apps/ios/THIRD_PARTY_FONTS.md`.
- Loading or display changes: update `apps/ios/Tests/LicenseDocumentLoaderTests.swift` and `apps/ios/Tests/SwiftUIRenderSmokeTests.swift`, then run focused iOS tests.

## App Store and TestFlight Releases

- Agent-driven iOS uploads must use only `pnpm ios:release:upload`. The default destination is App Store staging; `--destination testflight` distributes to the configured external TestFlight group without staging the App Store listing.
- Run **iOS Store Release** from `main` with operation `release` or `testflight`, or use the matching `pnpm ios:release:upload` destination locally. The release entry point owns live planning, generated notes, the unchanged source SHA, upload, and staging of the processed build. It saves notes as an immutable artifact and does not edit tracked files or create preparation commits or metadata PRs.
- The planner derives the gateway version from root `package.json`. App Store staging reuses the one editable revision for that gateway, retries an unreleased revision found in App Store Connect build-upload history, and allocates the next revision only after released history. Historical exact gateway versions consume revision zero.
- Do not infer release identity from the current date, mobile-release refs, or generated local files.
- If `pnpm ios:release:upload` exits non-zero, stop immediately and report the failing step.
- After a failed `pnpm ios:release:upload`, do not continue with a lower-level upload path. For a confirmed upload with a recorded source whose processing, notes, build selection, or TestFlight distribution failed, use `node scripts/mobile-release.mjs stage --platform ios --recovery-dir DIR` with its saved artifacts; this must never reupload or regenerate notes. Otherwise inspect and reconcile App Store Connect state before another upload attempt.
- Daily TestFlight runs use the `ios-testflight` environment, the configured external group ID, and existing beta metadata. Submit for TestFlight beta review when required and enable automatic tester notification; preserve pending reviews and use saved-artifact recovery for partially completed distribution. See [TestFlight distribution](VERSIONING.md#testflight-distribution).
- Do not submit an iOS App Store version for App Review. App Review submission stays manual unless the user explicitly asks to submit a specific already-prepared version after the failed state has been reported.
- `pnpm ios:release:archive` is for local archive validation only. It is not a fallback release path after screenshot, metadata, or upload-lane failure.
