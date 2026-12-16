import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import {
  createGitUpdateFixture,
  runFixtureGit as git,
} from "./update-runner-git-candidate.test-support.js";
import type { UpdateStepProgress } from "./update-runner-types.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

it("records an unset upstream config key as a completed read, not a failing check", async () => {
  const directory = await fs.realpath(directories.make("openclaw-git-config-read-"));
  const fixture = await createGitUpdateFixture(directory);
  await fixture.advanceRemote();
  await git(fixture.root, "checkout", "-b", "feature");
  await git(fixture.root, "config", "--unset", "branch.main.remote");

  const result = await fixture.update();

  expect(result).toMatchObject({ status: "skipped", reason: "no-upstream" });
  const reads = result.steps.filter((step) => step.name === "git-config-update-upstream");
  expect(reads.map((step) => step.command)).toContainEqual(
    expect.stringContaining("config --get branch.main.remote"),
  );
  expect(reads.filter(isFailedUpdateStep)).toEqual([]);
  expect(reads.flatMap((step) => step.failureFacts ?? [])).toEqual([]);
});

it("replays local divergence without reporting its expected ancestry negative as a failure", async () => {
  const directory = await fs.realpath(directories.make("openclaw-git-local-replay-"));
  const fixture = await createGitUpdateFixture(directory);
  await fixture.advanceRemote();
  await fs.writeFile(path.join(fixture.root, "operator-local.txt"), "retained local change\n");
  await git(fixture.root, "add", "operator-local.txt");
  await git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-m", "local change");
  fixture.beforeSha = await git(fixture.root, "rev-parse", "HEAD");
  await fixture.writeRuntime();
  const ancestryCodes: Array<number | null> = [];
  const runCommand = fixture.runCommand;
  fixture.runCommand = async (argv, options) => {
    const result = await runCommand(argv, options);
    if (argv.includes("merge-base") && argv.includes("--is-ancestor")) {
      ancestryCodes.push(result.code);
    }
    return result;
  };
  const completed: Array<Parameters<NonNullable<UpdateStepProgress["onStepComplete"]>>[0]> = [];
  const result = await fixture.update({
    progress: {
      onStepComplete: (step) => {
        completed.push(step);
      },
    },
  });

  expect(result.status).toBe("ok");
  expect(ancestryCodes).toContain(1);
  expect(await fs.readFile(path.join(result.root!, "operator-local.txt"), "utf8")).toBe(
    "retained local change\n",
  );
  expect(result.steps.some((step) => step.name === "preflight-node-ancestry")).toBe(false);
  expect(completed.some((step) => step.name === "preflight-node-ancestry")).toBe(false);
  expect(result.steps.filter(isFailedUpdateStep)).toEqual([]);
  expect(completed.filter(isFailedUpdateStep)).toEqual([]);
});
