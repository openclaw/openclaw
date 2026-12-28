---
name: android-e2e
description: Android app on the emulator - build, install, launch, pair with an isolated Gateway, drive the UI with adb, screenshots, logcat and crashes, focused unit tests, and end-to-end proof.
---

# Android E2E

Work from the checkout root. One-time machine and checkout steps, and the isolated Gateway profile, are in [Setup](#setup).

Values used below:

- `ANDROID_HOME`: the SDK, for the `adb` and emulator paths below. On macOS: `export ANDROID_HOME="$HOME/Library/Android/sdk"`. `pnpm android:*` and `scripts/run-android-gradle.mts` find the SDK on their own.
- `adb="$ANDROID_HOME/platform-tools/adb"`.
- `$serial`: the emulator serial, `emulator-<port>` from the port you boot it on. Pass `-s "$serial"` to every `adb` command, including `reverse` and `emu kill`, so nothing reaches another attached device.
- `$pkg`: `ai.openclaw.app.debug` for debug builds (`ai.openclaw.app` plus the debug suffix). The launcher activity is `ai.openclaw.app.MainActivity`.
- `oc`: `node openclaw.mjs --profile android-emu`.

## Build and run

1. Boot an existing AVD headless. `-read-only` keeps your AVD's disk and snapshot unchanged, so installs and data wipes vanish on exit:

   ```sh
   "$ANDROID_HOME/emulator/emulator" -list-avds
   "$ANDROID_HOME/emulator/emulator" -avd <avd> -port 5580 -read-only -no-snapshot -no-window -no-audio -no-boot-anim   # long-running; serial=emulator-5580
   "$adb" -s "$serial" wait-for-device shell 'while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 2; done; getprop ro.build.version.sdk'
   ```

   Turn off animations for stable screenshots: `"$adb" -s "$serial" shell settings put global window_animation_scale 0`, then the same for `transition_animation_scale` and `animator_duration_scale`.

2. Build: `pnpm android:assemble` (phone Play debug, Wear and shared). The phone APK is `apps/android/app/build/outputs/apk/play/debug/openclaw-<version>-debug-play-debug.apk`.
3. Install and launch:
   - When the emulator is the only device attached: `ANDROID_SERIAL="$serial" pnpm android:run` installs and cold-launches the app.
   - When other devices are attached, use `adb -s`:

     ```sh
     "$adb" -s "$serial" install -r apps/android/app/build/outputs/apk/play/debug/openclaw-<version>-debug-play-debug.apk
     ```

   After either path, clear the app's data and launch it again:

   ```sh
   "$adb" -s "$serial" shell pm clear "$pkg"
   "$adb" -s "$serial" shell am start -W -n "$pkg/ai.openclaw.app.MainActivity"
   ```

   Both install paths keep existing app data. A reused AVD can already hold a paired debug app from earlier work, possibly pointing at another Gateway. Run `pm clear` before every proof so the app opens on **Welcome to OpenClaw**. Do not read the old data.

## Drive the UI

1. See the screen: `"$adb" -s "$serial" exec-out screencap -p > .artifacts/android-e2e/<name>.png`, then view the PNG. `.artifacts/` is gitignored.
2. List elements: `"$adb" -s "$serial" exec-out uiautomator dump /dev/tty` prints the whole hierarchy (10–30 KB). For a short list, dump on the device, pull it, and filter on the host. Filtering through `adb shell grep` fails because the device shell re-parses the pattern.

   ```sh
   "$adb" -s "$serial" shell uiautomator dump /sdcard/ui.xml
   "$adb" -s "$serial" pull /sdcard/ui.xml .artifacts/android-e2e/ui.xml
   grep -oE '(text|content-desc)="[^"]+"|class="android.widget.EditText"|bounds="[^"]+"' .artifacts/android-e2e/ui.xml
   ```

   The dump shows text, content descriptions and bounds in device pixels. Compose test tags are not exposed as resource IDs, so match by visible text or `content-desc` (`Show Sidebar`, `Search`, `Chat actions`, `Back`).

3. Act: `"$adb" -s "$serial" shell input tap <x> <y>` at the centre of an element's bounds. Type into a focused field with `input text`; write spaces as `%s` (`input text UXSTREAM%schunks=5%sinterval=50`).
4. Take a fresh dump after every screen change. When the keyboard is up, read button positions from a screenshot; the dump can lag behind it.

## Logs and crashes

Act first, then read the buffer once with `-d`:

- App tags: `"$adb" -s "$serial" logcat -d -v brief -s OpenClaw OpenClawRuntime OpenClawGateway OpenClawNode OpenClawNodeService OpenClawChat DeviceAuth AndroidRuntime`. These tags log warnings and failures; a healthy connect and chat writes nothing to them.
- Everything from the app process: `"$adb" -s "$serial" shell pidof "$pkg"`, then `"$adb" -s "$serial" logcat -d --pid=<pid>`. Expect hundreds of long lines; filter before reading.
- Crashes: `"$adb" -s "$serial" logcat -d -b crash`. This includes system processes (a Google TTS `SIGILL` at boot is common on emulators); look for `$pkg` in the `Cmdline:` or `>>> … <<<` line.
- Gateway side: the isolated Gateway's log is `~/.openclaw-android-emu/logs/`. It records pairing (`device pairing auto-approved`), each client connection (`client=openclaw-android … remote=127.0.0.1`) and chat sends.

## Tests

Require the touched unit tests to pass. Run a focused class through the repo's Gradle wrapper:

```sh
node --import ./scripts/tsx.mjs scripts/run-android-gradle.mts --proof :app:testPlayDebugUnitTest --tests ai.openclaw.app.AndroidLicenseNoticesTest
grep -h -o '<testsuite [^>]*>' apps/android/app/build/test-results/testPlayDebugUnitTest/TEST-<class>.xml
```

`BUILD SUCCESSFUL` alone does not prove the filter matched; check `tests=` and `failures=` in the report.

`pnpm android:release:validate` runs a full release-grade phone and Wear validation with its own Gateway, mock model and AVDs. For its requirements and arguments, see [Release validation](../../../apps/android/README.md#release-validation) in the Android README.

## Prove a change end to end

1. Use the `android-emu` profile from [Setup](#setup) step 3. Check that ports 19035 and 44180 are free with `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
2. Start two long-running services, the mock first. Wait for it to print `QA mock OpenAI: http://127.0.0.1:44180` before starting the Gateway; its first run rebuilds `dist` with the private QA entry (about a minute).

   ```sh
   OPENCLAW_BUILD_PRIVATE_QA=1 OPENCLAW_ENABLE_PRIVATE_QA_CLI=1 node scripts/run-node.mjs qa mock-openai --port 44180
   node openclaw.mjs --profile android-emu gateway --bind loopback
   ```

   Ready when `lsof -nP -iTCP:19035 -sTCP:LISTEN` shows `127.0.0.1:19035`.

3. Let the emulator reach the loopback Gateway: `"$adb" -s "$serial" reverse tcp:19035 tcp:19035`; `"$adb" -s "$serial" reverse --list` shows it.
4. Pair through the real onboarding UI with a setup code:
   1. `oc qr --url ws://127.0.0.1:19035 --setup-code-only` prints a short-lived code.
   2. In the app: **Continue** → **Scan QR or setup code** → **Enter setup code**, tap the field, `input text <code>`, tap **Use setup code**.
   3. The trust prompt must show `http://127.0.0.1:19035`. Leave proxy authentication on **None** and tap **Connect**.
   4. **Gateway paired** appears without a manual approval (the setup code's bootstrap token approves it). Check `oc devices list` shows a `sdk_gphone64_arm64` row with `node, operator` roles. A reused profile keeps one row per earlier pairing; the current one's Device ID starts with the suffix in the chat header.
   5. **Continue**, then **Continue** on Permissions without allowing anything. Overview shows **Online**, agent `main` and Nodes **1 online** (**1 of N online** when the profile holds earlier pairings).
5. Chat round trip: open **Chat**, tap the `Message main` field, `input text UXSTREAM%schunks=5%sinterval=50`, tap the send button (read its position from a screenshot), wait a few seconds, then dump. The mock streams a short markdown reply ending in `UX-STREAM-END`; require that marker in the dump and the screenshot.
6. Compare builds: the same steps on `main` and on the change, each after `pm clear`, with matching screenshots. For PR evidence follow the [PR visual-proof standard](../openclaw-pr-maintainer/references/media.md#pr-visual-proof). Do not change `android:screenshots` or the store screenshot output.
7. Clean up:
   1. `"$adb" -s "$serial" reverse --remove tcp:19035`.
   2. Stop the Gateway and the mock (the Gateway log ends with `shutdown … completed cleanly`).
   3. `"$adb" -s "$serial" emu kill`; with `-read-only` the emulator logs that the snapshot save was ignored.
   4. Check `lsof -nP -iTCP:19035 -iTCP:44180 -sTCP:LISTEN` prints nothing.

Show the behavior on the change and its absence on `main` with screenshots or recorded output.

## Setup

Each step ends on a check.

1. JDK 17, the Android SDK with `platform-tools` and `emulator`, and at least one AVD. Check: `java -version` reports 17, `"$adb" version` runs, and `"$ANDROID_HOME/emulator/emulator" -list-avds` lists an AVD.
2. Checkout: `pnpm install --frozen-lockfile`. Check: `pnpm android:assemble` ends with `BUILD SUCCESSFUL`.
3. The `android-emu` Gateway profile, created once, with the Gateway stopped:
   1. `node scripts/run-node.mjs --profile android-emu config set gateway.mode local`. This builds `dist` on first use and creates `~/.openclaw-android-emu`.
   2. Write this batch to a file outside the repo, with a token from `openssl rand -hex 24`, apply it with `oc config set --batch-file <file>`, then trash the file:

      ```json
      [
        { "path": "gateway.port", "value": 19035 },
        { "path": "gateway.auth.mode", "value": "token" },
        { "path": "gateway.auth.token", "value": "<token>" },
        { "path": "models.mode", "value": "replace" },
        {
          "path": "models.providers.mock-openai",
          "value": {
            "baseUrl": "http://127.0.0.1:44180/v1",
            "apiKey": "test",
            "api": "openai-responses",
            "request": { "allowPrivateNetwork": true },
            "models": [
              {
                "id": "gpt-5.6-luna",
                "name": "gpt-5.6-luna",
                "api": "openai-responses",
                "compat": { "sendSessionIdHeader": true },
                "reasoning": true,
                "input": ["text", "image"],
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
                "contextWindow": 128000,
                "maxTokens": 4096
              }
            ]
          }
        },
        { "path": "agents.defaults.model", "value": { "primary": "mock-openai/gpt-5.6-luna" } },
        {
          "path": "agents.defaults.models",
          "value": {
            "mock-openai/gpt-5.6-luna": {
              "params": { "transport": "sse", "openaiWsWarmup": false }
            }
          }
        }
      ]
      ```

   The profile lives only in `~/.openclaw-android-emu` and never touches the operator's Gateway or `~/.openclaw`. Remove it with `trash ~/.openclaw-android-emu`. Check: `oc config set --batch-file` reports `Updated 7 config paths`, and `~/.openclaw-android-emu/openclaw.json` exists.
