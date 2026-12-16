import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { resolveWorkflowBash } from "../helpers/workflow-bash.js";
import {
  readAndroidToolchainAction,
  readWorkflow,
  requiredWorkflowStep,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const install = requiredWorkflowStep(
  readAndroidToolchainAction().runs.steps,
  "Install Android SDK packages",
);
const zipError = "Error reading Zip content from a SeekableByteChannel";

function runInstall(failures: number, status = 1, message = zipError, teeFailure = false) {
  const root = tempDirs.make("android-sdk-install-");
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls");
  const sleeps = path.join(root, "sleeps");
  const sdk = path.join(root, "sdk with spaces");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "sdkmanager"),
    [
      "#!/bin/bash",
      "set -eu",
      'if [[ "$2" == --licenses ]]; then exit 0; fi',
      'printf "%s\\0" "$@" >> "$SDK_TEST_CALLS"',
      'printf "\\n" >> "$SDK_TEST_CALLS"',
      'count=0; if [[ -f "$SDK_TEST_COUNT" ]]; then read -r count < "$SDK_TEST_COUNT"; fi',
      'count=$((count + 1)); printf "%s\\n" "$count" > "$SDK_TEST_COUNT"',
      "if ((count <= SDK_TEST_FAILURES)); then",
      '  printf "%s\\n" "$SDK_TEST_ERROR" >&2',
      '  exit "$SDK_TEST_STATUS"',
      "fi",
      'printf "installed on attempt %s\\n" "$count"',
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, "sleep"),
    '#!/bin/bash\nprintf "%s\\n" "$1" >> "$SDK_TEST_SLEEPS"\n',
    {
      mode: 0o755,
    },
  );
  if (teeFailure) {
    writeFileSync(path.join(bin, "tee"), '#!/bin/bash\n/usr/bin/tee "$@"\nexit 23\n', {
      mode: 0o755,
    });
  }
  const result = spawnSync(resolveWorkflowBash(), ["-c", install.run!], {
    encoding: "utf8",
    timeout: 5_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      ANDROID_SDK_ROOT: sdk,
      GITHUB_ACTION_PATH: path.resolve(".github/actions/setup-android-toolchain"),
      RUNNER_TEMP: root,
      RUNNER_ARCH: "X64",
      INSTALL_SCREENSHOT_EMULATORS: "true",
      SDK_TEST_CALLS: calls,
      SDK_TEST_COUNT: path.join(root, "count"),
      SDK_TEST_SLEEPS: sleeps,
      SDK_TEST_FAILURES: String(failures),
      SDK_TEST_STATUS: String(status),
      SDK_TEST_ERROR: message,
    },
  });
  return {
    result,
    sdk,
    calls: existsSync(calls)
      ? readFileSync(calls, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => line.split("\0").filter(Boolean))
      : [],
    sleeps: existsSync(sleeps) ? readFileSync(sleeps, "utf8").trim().split("\n") : [],
  };
}

it.skipIf(process.platform === "win32")(
  "recovers archive read failures without changing the requested SDK packages",
  () => {
    const { result, sdk, calls, sleeps } = runInstall(2);
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.slice(0, 2)).toEqual([`--sdk_root=${sdk}`, "--install"]);
    expect(calls[0]).toContain("emulator");
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]).toEqual(calls[0]);
    expect(sleeps).toEqual(["5", "10"]);
    expect(result.stdout.match(new RegExp(zipError, "g"))).toHaveLength(2);
    expect(result.stdout).toContain("installed on attempt 3");
  },
);

it.skipIf(process.platform === "win32").each([
  [0, 1, zipError, false, 0, 1],
  [3, 1, zipError, false, 1, 3],
  [3, 7, "package is unavailable", false, 7, 1],
  [3, 130, zipError, false, 130, 1],
  [3, 1, zipError, true, 23, 1],
] as const)(
  "preserves installation outcome for failures=%i status=%i message=%s teeFailure=%s",
  (failures, status, message, teeFailure, expectedStatus, attempts) => {
    const { result, calls, sleeps } = runInstall(failures, status, message, teeFailure);
    expect(result.status, result.stderr).toBe(expectedStatus);
    expect(calls).toHaveLength(attempts);
    expect(sleeps).toHaveLength(attempts - 1);
  },
);

it("runs the iroh Android consumer when its toolchain action changes", () => {
  const workflow = readWorkflow(".github/workflows/iroh-ffi.yml");
  for (const event of ["push", "pull_request"]) {
    const patterns = workflow.on[event].paths as string[];
    for (const file of ["action.yml", "install-packages.sh"]) {
      expect(
        patterns.some((pattern) =>
          path.matchesGlob(`.github/actions/setup-android-toolchain/${file}`, pattern),
        ),
      ).toBe(true);
    }
  }
});
