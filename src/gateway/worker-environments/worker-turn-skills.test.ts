import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { finalizeAgentToolAvailability } from "../../agents/agent-tool-availability.js";
import { preparePluginHarnessSkills } from "../../agents/embedded-agent-runner/skill-runtime.js";
import { bindHostSkillCatalog } from "../../agents/harness/host-skills.js";
import {
  installSessionPlacementAdmissionProvider,
  withLocalSessionPlacementTurnSettlement,
  withSessionPlacementTurnAdmission,
} from "../../agents/session-placement-admission.js";
import { resolveSessionPlacementComputer } from "../../agents/session-placement-computer.js";
import {
  resolveSessionSkillResourceMounts,
  resolveSessionSkillResourceSnapshot,
} from "../../agents/session-placement-skill-resources.js";
import { createAgentToolsSandboxContext } from "../../agents/test-helpers/agent-tools-sandbox-context.js";
import { createInstalledSkillTools } from "../../agents/tools/installed-skill-tools.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { loadWorkspaceSkills } from "../../skills/loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../../skills/loading/workspace-skill-prompt.js";
import type { SkillSnapshot } from "../../skills/types.js";
import * as worker from "./worker-turn-launcher.test-support.js";
import { WORKER_ATTACHMENT_DIRECTORY_PREFIX } from "./workspace-path-exclusions.js";

let removeProvider: (() => void) | undefined;

beforeEach(worker.setupWorkerTurnLauncherTest);
afterEach(async () => {
  removeProvider?.();
  removeProvider = undefined;
  await worker.cleanupWorkerTurnLauncherTest();
  vi.unstubAllEnvs();
});

it("materializes fresh skill resources for each remote-exec local run and removes them afterward", async () => {
  const physicalRoot = await realpath(worker.root);
  const bin = path.join(physicalRoot, "bin");
  const remote = path.join(physicalRoot, "remote");
  await Promise.all([mkdir(bin), mkdir(remote)]);
  await writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
  await worker.seedActivePlacement("remote-exec", remote);
  const body = "---\ndescription: Write plain text files\n---\n# Plain text\nUse the write tool.\n";
  const skillDir = path.join(physicalRoot, "skills", "plain-text");
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), body);
  let reference = "Supporting instructions.\n";
  await writeFile(path.join(skillDir, "reference.md"), reference);
  const skillsSnapshot = await buildSkillSnapshot(physicalRoot, {
    entries: loadWorkspaceSkills(physicalRoot, { workspaceOnly: true }),
  });
  const tunnel = worker.createRemoteExecTunnel({
    runWorkspaceCommand: vi.fn(worker.runWorkspaceCommandIn(remote)),
  });
  const provider = worker.createWorkerSessionTurnPlacementProvider({
    placements: worker.placements,
    environments: worker.workerTurnEnvironments(tunnel),
  });
  const resourceDirectories = async () =>
    (await readdir(remote)).filter((entry) => entry.startsWith(WORKER_ATTACHMENT_DIRECTORY_PREFIX));
  const observed: Array<{ reference: string; search: unknown; read: unknown }> = [];
  const runLocal = vi.fn(async () => {
    const delivered = resolveSessionSkillResourceSnapshot(skillsSnapshot);
    const mounts = resolveSessionSkillResourceMounts();
    expect(delivered).toBeDefined();
    expect(delivered).not.toBe(skillsSnapshot);
    expect(mounts).toHaveLength(1);
    const mounted = mounts![0]!.containerPath;
    expect(path.relative(remote, mounted)).toMatch(
      new RegExp(`^${WORKER_ATTACHMENT_DIRECTORY_PREFIX}[^/]+(?:/|$)`, "u"),
    );
    expect(await resourceDirectories()).toHaveLength(1);
    expect(await readFile(path.join(mounted, "SKILL.md"), "utf8")).toBe(body);
    const sandbox = {
      ...createAgentToolsSandboxContext({
        workspaceDir: "/unreadable/gateway",
        containerWorkdir: remote,
      }),
      backendId: "node" as const,
      readOnlyResourceMounts: mounts!,
    };
    const catalog = bindHostSkillCatalog({
      snapshot: delivered!,
      workspaceDir: sandbox.workspaceDir,
      sandbox,
      readable: true,
      assertCurrent: () => {},
    })();
    expect(catalog.map((skill) => skill.location)).toEqual([`${mounted}/SKILL.md`]);
    const tools = createInstalledSkillTools(catalog);
    finalizeAgentToolAvailability(tools);
    observed.push({
      reference: await readFile(path.join(mounted, "reference.md"), "utf8"),
      search: (await tools[0]!.execute("search", { query: "write plain text file", limit: 1 }))
        .details,
      read: (await tools[1]!.execute("read", { name: "plain-text" })).details,
    });
    return { payloads: [{ text: "used skills" }], meta: { durationMs: 1 } };
  });
  const execute = async (runId: string) => {
    const input = worker.turn(runId);
    try {
      return await provider.executeTurn(
        { ...worker.sessionTarget, runId },
        { ...input, skillsSnapshot },
        runLocal,
      );
    } finally {
      input.preparedRunAdmission.close();
    }
  };

  await expect(execute("worker-skills")).resolves.toMatchObject({
    payloads: [{ text: "used skills" }],
  });
  expect(await resourceDirectories()).toEqual([]);
  reference = "Updated supporting instructions.\n";
  await writeFile(path.join(skillDir, "reference.md"), reference);
  await expect(execute("worker-skills-next")).resolves.toMatchObject({
    payloads: [{ text: "used skills" }],
  });
  expect(await resourceDirectories()).toEqual([]);

  expect(runLocal).toHaveBeenCalledTimes(2);
  expect(observed.map((entry) => entry.reference)).toEqual([
    "Supporting instructions.\n",
    "Updated supporting instructions.\n",
  ]);
  for (const entry of observed) {
    expect(entry.search).toMatchObject({ skills: [{ name: "plain-text" }], hasMore: false });
    expect(entry.read).toMatchObject({ content: body });
  }
  expect(worker.placements.get(worker.SESSION_ID)).toMatchObject({
    state: "active",
    turnClaim: null,
  });
});

async function createSkillSnapshot(name: string): Promise<SkillSnapshot> {
  const workspace = path.join(await realpath(worker.root), name);
  const skillDir = path.join(workspace, "skills", name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} notes\n---\n# ${name}\n`,
  );
  return await buildSkillSnapshot(workspace, {
    entries: loadWorkspaceSkills(workspace, { workspaceOnly: true }),
  });
}

async function readTurnSkills(skillsSnapshot: SkillSnapshot) {
  const prepared = await preparePluginHarnessSkills({
    attempt: { skillsSnapshot },
    effectiveWorkspace: worker.root,
    sandbox: undefined,
    sessionAgentId: "main",
  });
  return prepared.skillsSnapshot;
}

async function createPlacedChild() {
  const remote = path.join(await realpath(worker.root), "remote");
  await mkdir(remote);
  await worker.seedActivePlacement("remote-exec", remote);
  const settling = createDeferred();
  const allowSettlement = createDeferred();
  const descriptor = worker.computerDescriptor("worker-desktop");
  const computer = { resolveNode: async () => descriptor, invoke: vi.fn() };
  let ran = false;
  const tunnel = worker.createRemoteExecTunnel({
    runWorkspaceCommand: vi.fn(worker.runWorkspaceCommandIn(remote)),
    reconcileWorkspace: vi.fn(async (request) => {
      if (ran) {
        settling.resolve();
        await allowSettlement.promise;
      }
      return await worker.reconcileUnchangedLocalWorkspace(request);
    }),
  });
  removeProvider = installSessionPlacementAdmissionProvider(
    worker.createWorkerSessionTurnPlacementProvider({
      placements: worker.placements,
      environments: worker.workerTurnEnvironments(tunnel, {
        prepareComputer: async () => ({ descriptor, bind: () => computer, close: async () => {} }),
      }),
    }),
  );
  const skillsSnapshot = await createSkillSnapshot("child-skill");
  const run = async (task: () => Promise<void>) => {
    const runId = "run-child";
    const input = { ...worker.turn(runId), skillsSnapshot };
    try {
      await withSessionPlacementTurnAdmission(
        { ...worker.sessionTarget, runId },
        input,
        async () => {
          await task();
          ran = true;
          return { meta: { durationMs: 1 } };
        },
      );
    } finally {
      input.preparedRunAdmission.close();
    }
  };
  return {
    allowSettlement: allowSettlement.resolve,
    computer,
    run,
    settling: settling.promise,
    skillsSnapshot,
  };
}

async function createLocalParent(entry: "embedded" | "CLI") {
  const runId = "run-parent";
  const target = {
    ...worker.sessionTarget,
    sessionId: "session-parent",
    sessionKey: "agent:main:parent",
  };
  const sessionEntry = { sessionId: target.sessionId, updatedAt: Date.now() };
  await patchSessionEntryCore(target, () => sessionEntry, {
    fallbackEntry: sessionEntry,
    skipMaintenance: true,
  });
  const skillsSnapshot = await createSkillSnapshot("parent-skill");
  const run = async () => {
    const input = {
      ...worker.turn(runId),
      ...target,
      sessionFile: target.sessionKey,
      sessionTarget: target,
      skillsSnapshot,
    };
    const seen: { skills?: SkillSnapshot; computer?: unknown } = {};
    const task = async () => {
      seen.computer = resolveSessionPlacementComputer(createOperationalRunInstanceRef(runId));
      seen.skills = await readTurnSkills(skillsSnapshot);
      return { meta: { durationMs: 1 } };
    };
    try {
      await (entry === "embedded"
        ? withSessionPlacementTurnAdmission({ ...target, runId }, input, task)
        : withLocalSessionPlacementTurnSettlement({ ...target, runId }, task, input));
    } finally {
      input.preparedRunAdmission.close();
    }
    return seen;
  };
  return { run, skillsSnapshot };
}

it.each([
  { entry: "embedded", moment: "while the child settles" },
  { entry: "embedded", moment: "after the child settled" },
  { entry: "CLI", moment: "after the child settled" },
] as const)(
  "runs $entry parent work started by a placed child with its own skills and computer $moment",
  async ({ entry, moment }) => {
    const child = await createPlacedChild();
    const parent = await createLocalParent(entry);
    const wake = createDeferred();
    let parentTurn: ReturnType<typeof parent.run> | undefined;
    const childTurn = child.run(async () => {
      parentTurn = wake.promise.then(parent.run);
      parentTurn.catch(() => {});
    });
    try {
      await Promise.race([child.settling, childTurn]);
      if (moment === "after the child settled") {
        child.allowSettlement();
        await childTurn;
        expect(worker.placements.get(worker.SESSION_ID)).toMatchObject({
          state: "active",
          turnClaim: null,
        });
      }
      wake.resolve();
      const seen = await parentTurn!;
      expect(seen.skills).toBe(parent.skillsSnapshot);
      expect(seen.computer).toBeUndefined();
    } finally {
      child.allowSettlement();
      await childTurn;
    }
  },
);

it("keeps a placed child's own skills and computer, and rejects its late access", async () => {
  const child = await createPlacedChild();
  child.allowSettlement();
  const release = createDeferred();
  let late: Promise<SkillSnapshot | undefined> | undefined;
  await child.run(async () => {
    expect(await readTurnSkills(child.skillsSnapshot)).not.toBe(child.skillsSnapshot);
    expect(resolveSessionPlacementComputer(createOperationalRunInstanceRef("run-child"))).toBe(
      child.computer,
    );
    late = release.promise.then(() => readTurnSkills(child.skillsSnapshot));
    late.catch(() => {});
  });
  release.resolve();
  await expect(late).rejects.toThrow(`Session ${worker.SESSION_ID} placement changed. Retry.`);
});
