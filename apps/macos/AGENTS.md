# macOS app

- Dashboard owns preferences and Gateway data. Native owns local capabilities, bridge panels and offline Connection tabs: Connection, Gateways, About and developer-only Debug.
- Use only `openclawDeviceSettings` for device settings and `openclawBrowser` for native tabs. Match wire keys and types. Mutate through native owners, never `openclaw.json`.
- Preserve `AppLaunchRuntimePlan` (`AppLaunchPresentationPolicy.swift`) and `--background-only` startup behavior.
- Build app: `swift build --package-path apps/macos --build-system native --product OpenClaw`.
- Compile tests: `swift build --package-path apps/macos --build-system native --build-tests`.
- Follow the [source-comment rule](../../AGENTS.md#design) for Swift. Preserve the `// swift-tools-version:` directive at the start of `Package.swift`.
- Swift checks: `scripts/lint-swift.sh macos`; `scripts/format-swift.sh macos`.
- Changed strings: `pnpm native:i18n:verify`. Generate inventory only with `pnpm native:i18n:baseline`. Never edit translation memory.
- Follow `contributing/platforms/mac/dev-setup.md#run-native-tests-safely`. Never target operator Gateway or `~/.openclaw`. Isolate and clean defaults, temporary files and nonpersistent WebKit stores. Pure logic filters avoid AppDefaults, Keychain, windows and operator state.
- Use [PR visual proof](../../.agents/skills/openclaw-pr-maintainer/references/media.md#pr-visual-proof) except for store/release screenshots.
