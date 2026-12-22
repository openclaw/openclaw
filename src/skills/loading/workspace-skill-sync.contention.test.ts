import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { useWorkspaceFilesystemBlock } from "../../../test/helpers/workspace-filesystem-block.js";
import { closeSkillsWatchers, prepareLocalSkillSources } from "../runtime/refresh.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import { resolveSkillDiscoveryLimits } from "./skill-root-discovery.js";
import { runSkillsSyncFilesystem, SKILLS_SYNC_BATCH_SIZE } from "./workspace-skill-sync-files.js";
import { syncWorkspaceSkills } from "./workspace-skill-sync.runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const filesystemBlock = useWorkspaceFilesystemBlock("lstat");

beforeEach(() => closeSkillsWatchers(true));
afterEach(async () => {
  filesystemBlock.release();
  await closeSkillsWatchers(true);
});

async function createWorkspace(prefix: string, skill: string) {
  const workspace = tempDirs.make(prefix);
  await writeSkill({
    dir: path.join(workspace, "skills", skill),
    name: skill,
    description: skill,
  });
  return workspace;
}

const readSkill = (workspace: string, skill: string) =>
  fs.readFile(path.join(workspace, "skills", skill, "SKILL.md"), "utf8");

it("finishes another destination while a stalled startup keeps its order and custody", async ({
  signal,
}) => {
  const source = await createWorkspace("skill-contention-source-", "alpha");
  const stalledTarget = tempDirs.make("skill-contention-stalled-");
  const otherTarget = tempDirs.make("skill-contention-other-");
  const stalledSkills = path.join(stalledTarget, "skills");
  const revoked = new Error("stalled startup was revoked");
  let current = true;
  const sync = (targetWorkspaceDir: string, assertCurrent?: () => void) =>
    syncWorkspaceSkills({
      sourceWorkspaceDir: source,
      targetWorkspaceDir,
      bundledSkillsDir: path.join(source, ".bundled"),
      managedSkillsDir: path.join(source, ".managed"),
      config: { plugins: { enabled: false }, skills: { load: { watch: false } } },
      assertCurrent,
    });
  await sync(otherTarget);
  await fs.rm(path.join(otherTarget, "skills"), { recursive: true });
  await fs.mkdir(stalledSkills);

  const entered = filesystemBlock.arm(stalledSkills, 1);
  const stalled = sync(stalledTarget, () => {
    if (!current) {
      throw revoked;
    }
  });
  const refusal = stalled.catch((error: unknown) => error);
  const followed = vi.fn();
  let follower: Promise<unknown> | undefined;
  try {
    await withinTest(awaitGateBeforeSettlement(entered, stalled, "stalled destination"), signal);
    follower = sync(stalledTarget).then(followed);
    current = false;
    await withinTest(sync(otherTarget), signal);
    expect(await readSkill(otherTarget, "alpha")).toContain("name: alpha");
    expect(followed).not.toHaveBeenCalled();
    expect(await fs.readdir(stalledSkills)).toEqual([]);
  } finally {
    filesystemBlock.release();
    await Promise.allSettled([refusal, follower]);
  }
  expect(await refusal).toBe(revoked);
  expect(followed).toHaveBeenCalledOnce();
  expect(await readSkill(stalledTarget, "alpha")).toContain("name: alpha");
});

it("discovers a workspace batched behind another workspace's stalled scan", async ({ signal }) => {
  const stalledWorkspace = await createWorkspace("skill-scan-stalled-", "alpha");
  const otherWorkspace = await createWorkspace("skill-scan-other-", "beta");
  const discover = async (workspaceDir: string) => {
    const skills = path.join(workspaceDir, "skills");
    const { entries } = await prepareLocalSkillSources(
      {
        sourcePlan: {
          workspaceDir,
          roots: [{ dir: skills, source: "openclaw-workspace", tier: "workspace" }],
          pluginSkillRoots: [],
          managedSkillsDir: skills,
        },
        limits: resolveSkillDiscoveryLimits(),
        additionalBins: [],
      },
      { watch: false },
    );
    return entries.map((entry) => entry.skill.name);
  };
  const entered = filesystemBlock.arm(path.join(stalledWorkspace, "skills", "alpha"), 1);
  const stalled = discover(stalledWorkspace);
  const batched = discover(otherWorkspace);
  const settled = vi.fn();
  void stalled.then(settled, settled);
  try {
    await withinTest(awaitGateBeforeSettlement(entered, stalled, "stalled scan"), signal);
    expect(await withinTest(batched, signal)).toEqual(["beta"]);
    expect(await withinTest(discover(otherWorkspace), signal)).toEqual(["beta"]);
    expect(settled).not.toHaveBeenCalled();
  } finally {
    filesystemBlock.release();
    await Promise.allSettled([stalled, batched]);
  }
  expect(await stalled).toEqual(["alpha"]);
});

it("leaves shared file I/O threads free while a batch waits on its source", async () => {
  const defaultIoThreads = 4;
  const names = Array.from({ length: SKILLS_SYNC_BATCH_SIZE }, (_, index) => `skill-${index}`);
  const source = tempDirs.make("skill-batch-source-");
  const directory = path.join(tempDirs.make("skill-batch-target-"), "skills");
  for (const name of names) {
    await writeSkill({ dir: path.join(source, name), name, description: name });
  }
  const { target } = await runSkillsSyncFilesystem(
    { operation: "prepare", directory },
    () => {},
    () => {},
  );
  const lstat = fs.lstat;
  const released = Promise.withResolvers<void>();
  const waiting = new Set<string>();
  const spy = vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
    if (path.dirname(String(file)) === source) {
      waiting.add(String(file));
      await released.promise;
    }
    return await lstat(file, options);
  });
  const batch = runSkillsSyncFilesystem(
    {
      operation: "copy-batch",
      target,
      entries: names.map((name) => ({
        source: path.join(source, name),
        destination: path.join(directory, name),
        reconcile: false,
      })),
    },
    () => {},
    () => {},
  );
  try {
    await vi.waitFor(() => expect(waiting.size).toBeGreaterThan(0));
    await new Promise((resolve) => setImmediate(resolve));
    expect(waiting.size).toBeLessThan(defaultIoThreads);
  } finally {
    released.resolve();
    await Promise.allSettled([batch]);
    spy.mockRestore();
  }
  expect(await batch).toEqual({ failed: [] });
  expect(await fs.readdir(directory)).toEqual(expect.arrayContaining(names));
});
