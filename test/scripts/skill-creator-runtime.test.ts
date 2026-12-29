import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeRuntimePostBuildStamp } from "../../scripts/lib/local-build-metadata.mts";
import { resolveRunNodeInputSignature } from "../../scripts/lib/run-node-input-state.mts";
import { resolveRuntimePostBuildRequirement } from "../../scripts/run-node.mts";
import {
  listCoreRuntimePostBuildOutputs,
  runRuntimePostBuild,
} from "../../scripts/runtime-postbuild.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createCurrentGitSpawnRecorder,
  runNodeCommand,
  setupStampedProject,
  trackProjectWithGit,
} from "./run-node.test-support.js";
import { writeSkillCreatorSourceFixture } from "./skill-creator.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const node = resolveTestNodeExecPath();

it("refreshes missing or changed skill-creator assets while current source launches do no work", async () => {
  const cwd = dirs.make("skill-creator-runtime-");
  const output = "skills/skill-creator/scripts/skill-creator.mjs";
  writeSkillCreatorSourceFixture(cwd);
  // This fixture isolates CLI freshness. Real declared-tree packaging is covered
  // in skill-creator.test.ts; it must not download a sandbox runtime here.
  const manifest = path.join(cwd, "skills/skill-creator/SKILL.md");
  fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace(/^metadata:.*\n/mu, ""));
  await setupStampedProject(cwd, {
    trackConfig: true,
    files: {
      ".gitignore": `node_modules/\ndist/\ndist-runtime/\n.artifacts/\n${output}\n`,
    },
  });
  execFileSync(node, [path.join(cwd, "scripts/prepare-skill-creator.mjs")], { cwd });
  const original = fs.readFileSync(path.join(cwd, output), "utf8");
  fs.unlinkSync(path.join(cwd, output));
  await runRuntimePostBuild({ rootDir: cwd, timings: false });
  expect(fs.readFileSync(path.join(cwd, output), "utf8")).toBe(original);
  const { deps } = await trackProjectWithGit(cwd);
  writeRuntimePostBuildStamp({
    cwd,
    inputSignature: resolveRunNodeInputSignature(deps, "runtime"),
  });
  const { spawn, spawnCalls } = createCurrentGitSpawnRecorder();
  const postbuild = vi.fn((params: Parameters<typeof runRuntimePostBuild>[0]) =>
    runRuntimePostBuild({ ...params, timings: false }),
  );
  const launch = () =>
    runNodeCommand(cwd, {
      args: ["gateway", "run"],
      spawn,
      spawnSync: deps.spawnSync,
      runRuntimePostBuild: postbuild,
    });
  expect(listCoreRuntimePostBuildOutputs({ rootDir: cwd })).toContain(output);
  expect(await launch()).toBe(0);
  expect(postbuild).not.toHaveBeenCalled();

  fs.unlinkSync(path.join(cwd, output));
  expect(resolveRuntimePostBuildRequirement(deps).reason).toBe("missing_runtime_postbuild_output");
  expect(await launch()).toBe(0);
  expect(postbuild).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(cwd, output), "utf8")).toBe(original);

  for (const [input, before, after] of [
    ["scripts/skill-creator.mjs", "Skill is valid!", "Updated skill is valid!"],
    ["scripts/prepare-skill-creator.mjs", "// Generated from", "// Regenerated from"],
  ] as const) {
    const filename = path.join(cwd, input);
    const contents = fs.readFileSync(filename, "utf8");
    expect(contents).toContain(before);
    fs.writeFileSync(filename, contents.replace(before, after));
    expect(resolveRuntimePostBuildRequirement(deps).shouldSync).toBe(true);
    const calls = postbuild.mock.calls.length;
    expect(await launch()).toBe(0);
    expect(postbuild).toHaveBeenCalledTimes(calls + 1);
    expect(fs.readFileSync(path.join(cwd, output), "utf8")).toContain(after);
    expect(await launch()).toBe(0);
    expect(postbuild).toHaveBeenCalledTimes(calls + 1);
  }
  expect(spawnCalls).toHaveLength(6);
  expect(spawnCalls.every((args) => args.slice(1).join(" ") === "openclaw.mjs gateway run")).toBe(
    true,
  );
  expect(
    execFileSync(
      node,
      [path.join(cwd, output), "validate", path.join(cwd, "skills/skill-creator")],
      {
        cwd,
        env: { ...process.env, PATH: cwd },
        encoding: "utf8",
      },
    ),
  ).toContain("Updated skill is valid!");
});
