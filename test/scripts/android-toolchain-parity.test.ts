import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path, { matchesGlob } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  readWorkflow,
  requiredWorkflowStep,
  runGit,
  runWorkflowCommand,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const parity = requiredWorkflowStep(
  readWorkflow(".github/workflows/android-emulator-diagnostic.yml").jobs["validate-target"].steps,
  "Verify Android toolchain action parity",
);

it.skipIf(process.platform === "win32").each(["same", "changed", "missing"] as const)(
  "checks the committed SDK helper when the action YAML matches (%s)",
  (mode) => {
    const root = tempDirs.make("android-toolchain-parity-");
    for (const name of [".mobile-release-tooling", "candidate"]) {
      const repo = path.join(root, name);
      const action = path.join(repo, ".github/actions/setup-android-toolchain");
      mkdirSync(action, { recursive: true });
      runGit(repo, ["init", "--quiet", "--initial-branch=main", "--template="]);
      runGit(repo, ["config", "core.filemode", "true"]);
      writeFileSync(path.join(action, "action.yml"), "identical action YAML\n");
      if (name !== "candidate" || mode !== "missing") {
        const helper = path.join(action, "install-packages.sh");
        writeFileSync(helper, name === "candidate" && mode === "changed" ? "changed\n" : "same\n");
        chmodSync(helper, 0o755);
      }
      runGit(repo, ["add", "."]);
      runGit(repo, [
        "-c",
        "user.name=CI Fixture",
        "-c",
        "user.email=ci@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "fixture",
      ]);
    }
    const result = runWorkflowCommand("bash", ["-c", parity.run!], {
      cwd: root,
      env: { ...process.env, RUNNER_TEMP: root },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(mode === "same" ? 0 : 1);
  },
);

it("runs the iroh Android consumer when its toolchain action changes", () => {
  const workflow = readWorkflow(".github/workflows/iroh-ffi.yml");
  for (const event of ["push", "pull_request"]) {
    const patterns = workflow.on[event].paths as string[];
    for (const file of ["action.yml", "install-packages.sh"]) {
      expect(
        patterns.some((pattern) =>
          matchesGlob(`.github/actions/setup-android-toolchain/${file}`, pattern),
        ),
      ).toBe(true);
    }
  }
});
