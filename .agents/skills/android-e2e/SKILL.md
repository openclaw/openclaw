---
name: android-e2e
description: Android app on the emulator - build, install, launch, pair with an isolated Gateway, drive the UI with adb, screenshots, logcat and crashes, focused unit tests, and end-to-end proof.
---

# Android E2E

Work from the checkout root. One-time machine and checkout steps, and the isolated Gateway profile, are in [Setup](#setup).

Values used below. Shell variables do not persist between separate commands, so set these values again in each new shell, and never run an `adb` command with an empty `$serial`.

- `ANDROID_HOME`: the SDK, for the `adb` and emulator paths below. On macOS: `export ANDROID_HOME="$HOME/Library/Android/sdk"`. `pnpm android:*` and `scripts/run-android-gradle.mts` find the SDK on their own.
- `adb="$ANDROID_HOME/platform-tools/adb"`.
- `$serial`: the emulator serial, `emulator-<port>` from the port you boot it on. Pass `-s "$serial"` to every `adb` command, including `reverse` and `emu kill`, so nothing reaches another attached device. The only exception is the read-only `adb devices` check in Build and run step 1.
- `$pkg`: `ai.openclaw.app.debug` for debug builds (`ai.openclaw.app` plus the debug suffix). The launcher activity is `ai.openclaw.app.MainActivity`.
- `oc`: `node openclaw.mjs --profile android-emu`. Run every `oc`, Gateway, mock and `ios:behavior` command in a shell prepared by [Setup](#setup) step 3.

## Build and run

1. Choose a phone AVD running API 31 or newer. Boot it headless on ports you own. `-read-only` keeps your AVD's disk and snapshot unchanged, so installs and data wipes vanish on exit:

   ```sh
   "$ANDROID_HOME/emulator/emulator" -list-avds
   emulator_pid=
   booted=
   avd=<avd>
   port=5580
   serial="emulator-$port"
   [ -x "$adb" ] && ! lsof -nP -iTCP:"$port" -iTCP:"$((port + 1))" -sTCP:LISTEN >/dev/null && devices=$(perl -e 'alarm shift; exec @ARGV' 5 "$adb" devices) && ! printf '%s\n' "$devices" | grep -qw "$serial" &&
     { "$ANDROID_HOME/emulator/emulator" -avd "$avd" -port "$port" -read-only -no-snapshot -no-window -no-audio -no-boot-anim >"${TMPDIR:-/tmp}/android-e2e-emu-$port.log" 2>&1 </dev/null & emulator_pid=$!; } &&
     for try in $(seq 60); do
       kill -0 "$emulator_pid" || break
       [ "$(perl -e 'alarm shift; exec @ARGV' 5 "$adb" -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && booted=1 && break
       sleep 2
     done &&
     [ -n "$booted" ] && [ "$(perl -e 'alarm shift; exec @ARGV' 5 "$adb" -s "$serial" emu avd name | head -n 1 | tr -d '\r')" = "$avd" ] && kill -0 "$emulator_pid" && echo owned ||
     { echo "boot failed" >&2; [ -n "$emulator_pid" ] && kill "$emulator_pid"; false; }
   ```

   The wait makes 60 tries, 2 s apart, and cuts off each `adb` probe after 5 s, so it ends within about seven minutes and normally well under one; it also stops as soon as the emulator process exits. A failed boot prints `boot failed`, stops the emulator this attempt started, and exits non-zero. The emulator's own log is in `${TMPDIR:-/tmp}/android-e2e-emu-$port.log`. If `adb devices` fails or times out, check ADB before retrying. Try the next even `port` (5582, 5584, …) only if either port or the serial is taken. Nothing else may run against `$serial` until the chain prints `owned`.

   After `owned`, run `"$adb" -s "$serial" shell getprop ro.build.version.sdk`. Continue only if it reports 31 or higher.

   Turn off animations for stable screenshots: `"$adb" -s "$serial" shell settings put global window_animation_scale 0`, then the same for `transition_animation_scale` and `animator_duration_scale`.

2. Build the phone Play debug app in proof mode, which fails instead of skipping, then select the phone APK, install it, clear the app's data, and launch once:

   ```sh
   apk=
   [ -n "$serial" ] && node --import ./scripts/tsx.mjs scripts/run-android-gradle.mts --proof :app:assemblePlayDebug &&
     set -- apps/android/app/build/outputs/apk/play/debug/openclaw-*-play-debug.apk && [ "$#" -eq 1 ] && [ -f "$1" ] && apk="$1" &&
     "$adb" -s "$serial" install -r "$apk" &&
     [ "$("$adb" -s "$serial" shell pm clear "$pkg" | tr -d '\r')" = Success ] &&
     "$adb" -s "$serial" shell am start -W -n "$pkg/ai.openclaw.app.MainActivity"
   ```

   The app launches only if the build succeeds, the glob matches exactly one APK, `install -r` succeeds and `pm clear` prints exactly `Success`; `tr` strips the carriage return adb can add. `install -r` keeps existing app data. A reused AVD can already hold a paired debug app from earlier work, possibly pointing at another Gateway. Run `pm clear` before every proof so the app opens on the **OpenClaw** welcome screen with **Continue**. Do not read the old data. `pm clear` removes the app's credentials, but a Gateway the app paired with earlier keeps its paired-device record.

## Drive the UI

1. Create the output folder before the first screenshot or pull: `mkdir -p .artifacts/android-e2e`. `.artifacts/` is gitignored. See the screen: `"$adb" -s "$serial" exec-out screencap -p > .artifacts/android-e2e/<name>.png`, then view the PNG.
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

1. Prepare the shell with [Setup](#setup) step 3 and run its check. Use the `android-emu` profile from Setup step 4. Check that port 19035 is free with `lsof -nP -iTCP:19035 -sTCP:LISTEN`. Port 44180 may be held only by this task's mock from Setup step 4. If 44180 is held by a mock this task did not start, stop: the iOS behavior harness uses the same port.
2. Start two long-running services, the mock first unless it is still running from Setup step 4. Restart the mock if the checkout has changed since Setup: `run-node` rebuilds `dist`, and `openclaw.mjs` does not. Before starting the Gateway, `oc config get gateway.port` must print `19035`. Wait for the mock to print `QA mock OpenAI: http://127.0.0.1:44180` before starting the Gateway; its first run rebuilds `dist` with the private QA entry (about a minute).

   ```sh
   OPENCLAW_BUILD_PRIVATE_QA=1 OPENCLAW_ENABLE_PRIVATE_QA_CLI=1 node scripts/run-node.mjs qa mock-openai --port 44180
   node openclaw.mjs --profile android-emu gateway --bind loopback
   ```

   Ready when `lsof -nP -iTCP:19035 -sTCP:LISTEN` shows `127.0.0.1:19035`.

3. Let the emulator reach the loopback Gateway: `"$adb" -s "$serial" reverse tcp:19035 tcp:19035`; `"$adb" -s "$serial" reverse --list` shows it.
4. Pair through the real onboarding UI with a setup code:
   1. Run `oc devices list` and note the device IDs already listed.
   2. Tap **Continue** → **Enter setup code**, then tap the **Text below the QR code** field. Generate and type the short-lived code in one command, without printing it: `( set +x; [ "$OPENCLAW_STATE_DIR" = "$HOME/.openclaw-android-emu" ] && [ -n "$serial" ] && code=$(node openclaw.mjs --profile android-emu qr --url ws://127.0.0.1:19035 --setup-code-only) && [ -n "$code" ] && "$adb" -s "$serial" shell input text "$code" )`. Run it in the shell prepared by [Setup](#setup) step 3, and not in a recorded terminal session. The field masks the code on screen, so use screenshots to read positions; take no UI dump while the field holds the code, and keep screenshots of the populated field out of PR evidence. Tap **Continue**.
   3. The trust prompt must show `http://127.0.0.1:19035`; read it from a screenshot, not a dump. Leave **Proxy login** on **None** if shown and tap **Connect**.
   4. On **Connected to…**, tap **Open chat**. If **Node access** appears instead, tap **Continue to chat** without granting optional permissions.
   5. Run `oc devices list` again. Look for a paired device ID absent from the first list and verify it has the `operator` role.
5. Chat round trip: tap the `Message main` field, `input text UXSTREAM%schunks=5%sinterval=50`, tap the send button (read its position from a screenshot), wait a few seconds, then dump. The mock streams a short markdown reply ending in `UX-STREAM-END`; require that marker in the dump and the screenshot.
6. Compare builds: the same steps on `main` and on the change, each after `pm clear`, with matching screenshots. For PR evidence follow the [PR visual-proof standard](../openclaw-pr-maintainer/references/media.md#pr-visual-proof). Do not change `android:screenshots` or the store screenshot output.
7. Clean up:
   1. `"$adb" -s "$serial" reverse --remove tcp:19035`.
   2. Stop the Gateway and the mock with Ctrl-C in the shells that started them. Never stop them by process name, which can match the operator's Gateway. The Gateway log ends with `shutdown … completed cleanly`.
   3. `"$adb" -s "$serial" emu kill`; with `-read-only` the emulator logs that the snapshot save was ignored.
   4. Check `lsof -nP -iTCP:19035 -iTCP:44180 -sTCP:LISTEN` prints nothing.

State the specific difference this change makes: what `main` shows and what the change shows at the same step, each backed by a screenshot or recorded output from that step.

## Setup

Each step ends on a check.

1. JDK 17, the Android SDK with `platform-tools` and `emulator`, and a phone AVD running API 31 or newer. Check: `java -version` reports 17, `"$adb" version` runs, and `"$ANDROID_HOME/emulator/emulator" -list-avds` lists that AVD.
2. Checkout: `pnpm install --frozen-lockfile`. Check: `pnpm android:assemble` ends with `BUILD SUCCESSFUL`.
3. Isolated environment, in every shell that runs `oc`, the Gateway, the mock or `ios:behavior`. `--profile` alone keeps an inherited `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH`, and other inherited `OPENCLAW_*` variables can select another agent directory or Gateway. Clear them all, then set this task's paths:

   ```sh
   for name in $(env | sed -n 's/^\(OPENCLAW_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$name"; done
   unset PI_CODING_AGENT_DIR
   export OPENCLAW_PROFILE=android-emu
   export OPENCLAW_STATE_DIR="$HOME/.openclaw-android-emu"
   export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
   export OPENCLAW_WORKSPACE_DIR="$OPENCLAW_STATE_DIR/workspace"
   ```

   Check, before the first write in that shell: `env | grep -E '^(OPENCLAW_|PI_CODING_AGENT_DIR=)' | sort` prints exactly these four `OPENCLAW_` lines, each path absolute and under `~/.openclaw-android-emu`.

   Then claim the profile directory. If this fails, stop: the directory exists without the marker, so it belongs to someone else.

   ```sh
   { [ ! -e "$OPENCLAW_STATE_DIR" ] || [ -e "$OPENCLAW_STATE_DIR/.android-e2e" ]; } &&
     mkdir -p "$OPENCLAW_STATE_DIR" && touch "$OPENCLAW_STATE_DIR/.android-e2e"
   ```

   Later runs reuse the directory only because the marker is there.

4. The `android-emu` Gateway profile, created once, with the Gateway stopped:
   1. Check that 44180 is free (`lsof -nP -iTCP:44180 -sTCP:LISTEN` prints nothing), then build `dist`: start the mock with the first command in [Prove a change end to end](#prove-a-change-end-to-end) step 2 and wait for its URL. `openclaw.mjs` fails without a built `dist`. The mock can keep running.
   2. `[ -e "$OPENCLAW_STATE_DIR/.android-e2e" ] && ! lsof -nP -iTCP:19035 -sTCP:LISTEN >/dev/null && pnpm ios:behavior --setup --profile android-emu --port 19035`. It writes local mode, port 19035, token auth with a random token, and the `mock-openai/gpt-5.6-luna` model at `http://127.0.0.1:44180/v1`, then exits before any simulator work.

   Check: it prints `ios:behavior: profile android-emu uses mock-openai/gpt-5.6-luna on port 19035`, and `$OPENCLAW_CONFIG_PATH` exists. The profile never touches the operator's Gateway or `~/.openclaw`. Remove it only with `[ -e "$OPENCLAW_STATE_DIR/.android-e2e" ] && ! lsof -nP -iTCP:19035 -sTCP:LISTEN >/dev/null && trash "$OPENCLAW_STATE_DIR"`.
