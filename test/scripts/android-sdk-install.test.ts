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

it.skipIf(process.platform === "win32").each([
  ["21", "21.0.13+2-LTS", "X64", true],
  ["21.0.12+101.0.LTS", "21.0.12.1+1-LTS", "X64", true],
  ["21.0.12+101.0.LTS", "21.0.13+2-LTS", "X64", false],
  ["21", "21.0.13+2-LTS", "ARM64", true],
] as const)("selects Java %s from %s on %s", (requested, installed, arch, accepted) => {
  const imageArch = arch === "ARM64" ? "arm64" : "X64";
  const root = tempDirs.make("android-java-");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const calls = path.join(root, "curl-calls");
  writeFileSync(
    path.join(bin, "curl"),
    '#!/bin/bash\nprintf "%s\\n" "$@" >> "$CURL_CALLS"\nprintf "wrong archive" > "${!#}"\n',
    { mode: 0o755 },
  );
  const imageJdk = (major: number, version: string) => {
    const home = path.join(root, `runner jdk ${major}`);
    mkdirSync(path.join(home, "bin"), { recursive: true });
    for (const name of ["java", "javac"]) {
      writeFileSync(path.join(home, "bin", name), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    }
    writeFileSync(
      path.join(home, "release"),
      `IMPLEMENTOR="Eclipse Adoptium"\nJAVA_RUNTIME_VERSION="${version}"\n`,
    );
    return home;
  };
  const java17 = imageJdk(17, "17.0.21+2");
  const java21 = imageJdk(21, installed);
  const environment = path.join(root, "environment");
  const output = path.join(root, "output");
  const java = requiredWorkflowStep(readAndroidToolchainAction().runs.steps, "Setup Java");
  const result = spawnSync(resolveWorkflowBash(), ["-c", java.run!], {
    encoding: "utf8",
    timeout: 5_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      CURL_CALLS: calls,
      GITHUB_ACTION_PATH: path.resolve(".github/actions/setup-android-toolchain"),
      GITHUB_ENV: environment,
      GITHUB_OUTPUT: output,
      GITHUB_PATH: path.join(root, "path"),
      GRADLE_JAVA_VERSION: requested,
      GRADLE_OPTS: "-Dexisting=true",
      JAVA_HOME_17_ARM64: undefined,
      JAVA_HOME_21_ARM64: undefined,
      [`JAVA_HOME_17_${imageArch}`]: java17,
      [`JAVA_HOME_21_${imageArch}`]: java21,
      RUNNER_ARCH: arch,
      RUNNER_OS: arch === "ARM64" || process.platform === "darwin" ? "macOS" : "Linux",
      RUNNER_TEMP: root,
    },
  });
  if (accepted) {
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(calls)).toBe(false);
    expect(readFileSync(output, "utf8")).toContain(`path=${java21}\n`);
    const exported = readFileSync(environment, "utf8");
    expect(exported).toContain(`JAVA_HOME=${java17}\n`);
    expect(exported).toContain(`JAVA_HOME_17_${arch}=${java17}\n`);
    expect(exported).toContain(`JAVA_HOME_21_${arch}=${java21}\n`);
    expect(exported).toContain("GRADLE_OPTS=-Dexisting=true ");
    for (const prefix of ["-Dorg.gradle.", "-Dorg.gradle.project.org.gradle."]) {
      expect(exported).toContain(`${prefix}java.installations.auto-download=false`);
      expect(exported).toContain(`${prefix}java.installations.auto-detect=false`);
      expect(exported).toContain(
        `${prefix}java.installations.fromEnv=JAVA_HOME_17_${arch},JAVA_HOME_21_${arch}`,
      );
    }
  } else {
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/checksum|FAILED/i);
    expect(readFileSync(calls, "utf8")).toContain("/jdk-21.0.12.1%2B1/");
    expect(existsSync(environment)).toBe(false);
    expect(existsSync(output)).toBe(false);
  }
});

it("runs the iroh Android consumer when its toolchain action changes", () => {
  const workflow = readWorkflow(".github/workflows/iroh-ffi.yml");
  for (const event of ["push", "pull_request"]) {
    const patterns = workflow.on[event].paths as string[];
    for (const file of ["action.yml", "install-packages.sh", "setup-java.sh", "adoptium.asc"]) {
      expect(
        patterns.some((pattern) =>
          path.matchesGlob(`.github/actions/setup-android-toolchain/${file}`, pattern),
        ),
      ).toBe(true);
    }
  }
});
