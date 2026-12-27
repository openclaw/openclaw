# Send a follow-up after restarting OpenClaw

The same test pairs the debug app, sends two messages, reopens the chat and sends a third. It checks the last reply survives, the draft starts empty and the local mock receives each message once, in order. No API key or recording is needed.

Use a dedicated, booted English simulator or emulator. **The test reinstalls the app and clears its data.** Run these commands from the repository root, separately from `pnpm ios:test` and `pnpm android:test`. Skip the first two if the runtime is already built.

```bash
CI=1 pnpm install --frozen-lockfile
```

```bash
pnpm build:runtime
```

```bash
npm --prefix test/fixtures/mobile-chat install --ignore-scripts --no-audit --no-fund --package-lock=false
```

For iOS, set `IOS_UDID` to the simulator UUID and `IOS_APP` to the path of the Debug simulator build of `OpenClaw.app`.

```bash
node --import ./scripts/tsx.mjs test/fixtures/mobile-chat/run.ts ios "$IOS_UDID" "$IOS_APP"
```

For Android, set `ANDROID_SERIAL` to the emulator serial and `ANDROID_APK` to the Play debug APK path. The test needs `adb` on `PATH` and an unused reverse mapping for the temporary Gateway port.

```bash
node --import ./scripts/tsx.mjs test/fixtures/mobile-chat/run.ts android "$ANDROID_SERIAL" "$ANDROID_APK"
```

Append `--video` to keep two clips under `test/fixtures/mobile-chat/.e2e/`.
`onboarding.mp4` stops before setup code entry. Recording resumes after pairing in
`chat.mp4`, which includes the restart and follow-up. The launcher discards the
runner report and leaves tracing off. Review the clips before sharing.
