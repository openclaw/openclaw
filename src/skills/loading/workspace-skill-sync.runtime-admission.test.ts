import fs from "node:fs/promises";
import path from "node:path";
import { configureFsSafeNative, getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn, withinTest } from "../../../test/helpers/promise.js";
import {
  remapExplicitSkillSelectionPath,
  resolveSandboxSkillRuntimeInputs,
} from "../../agents/embedded-agent-runner/sandbox-skills.js";
import { prepareEmbeddedSkills } from "../../agents/embedded-agent-runner/skill-runtime.js";
import { resolveRuntimeSkillsPrompt } from "../../agents/embedded-agent-runner/skills-prompt.js";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { retainSandboxContainerUsage } from "../../agents/sandbox/container-usage.js";
import * as persistent from "../../agents/sandbox/persistent-exec.js";
import { acquireSandboxRuntimeUse } from "../../agents/sandbox/registry-lifecycle.js";
import {
  readRegistryEntry,
  removeRegistryEntry,
  updateRegistry,
  withSandboxRegistryEntryLock,
} from "../../agents/sandbox/registry.js";
import { useSandboxRegistryState } from "../../agents/sandbox/registry.test-support.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import * as sandboxPaths from "../../agents/sandbox/shared.js";
import { retireUnusedSandboxSkillGenerations } from "../../agents/sandbox/skill-runtime-retirement.js";
import * as runtimeAdmission from "../../agents/sandbox/skill-runtime.js";
import { ensureSandboxWorkspaceLayout } from "../../agents/sandbox/workspace-layout.js";
import { createAgentToolsSandboxContext } from "../../agents/test-helpers/agent-tools-sandbox-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import * as packageRoots from "../../infra/openclaw-root.js";
import { SANDBOX_NODE_ASSETS, sandboxNodeExecutable } from "../../shared/sandbox-node-runtime.js";
import { recordExplicitSkillSelectionFileHost } from "../discovery/skill-command-provenance.js";
import { prepareSkillBundle, readSkillBundleTree } from "../library/bundle.js";
import { bumpSkillsSnapshotVersion, getSkillsSnapshotVersion } from "../runtime/refresh-state.js";
import * as refresh from "../runtime/refresh.js";
import {
  recordRemoteSkillNodeInfo,
  removeRemoteNodeSkills,
  replaceRemoteNodeSkills,
} from "../runtime/remote-skills.js";
import type { SkillEligibilityContext } from "../types.js";
import {
  collectBundledSandboxSkills,
  prepareBundledSandboxSkillSources,
  SANDBOX_SKILL_MANIFEST,
} from "./bundled-sandbox-runtime.js";
import { useLoadingFixture, writeSkillFixture } from "./loading.test-support.js";
import { prepareWorkspaceSkills } from "./workspace-skill-loader.js";
import { buildSkillSnapshot } from "./workspace-skill-prompt.js";
import type { SyncedSkillGeneration } from "./workspace-skill-runtime-generation.js";
import {
  retireWorkspaceSkillGenerations,
  syncWorkspaceSkills,
} from "./workspace-skill-sync.runtime.js";

const fixture = useLoadingFixture("sandbox-skill-runtime-", "state");
afterEach(() => vi.restoreAllMocks());

function guest(runtimeId = "resumed"): SandboxBackendHandle {
  return {
    id: "docker",
    runtimeId,
    runtimeLabel: "fixture",
    workdir: "/workspace",
    buildExecSpec: vi.fn(),
    runShellCommand: vi.fn(),
  };
}

async function createFixture(skillDirectory = "demo") {
  const packageRoot = await fixture.createDir("package");
  const workspace = await fixture.createDir("workspace");
  const target = await fixture.createDir("target");
  const skill = path.join(packageRoot, "skills", skillDirectory);
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    path.join(skill, "SKILL.md"),
    '---\nname: demo\ndescription: Packaged helper\nmetadata: {"openclaw":{"sandboxRuntime":"node"}}\n---\nRun node helper.mjs.\n',
  );
  await fs.writeFile(path.join(skill, "helper.mjs"), 'console.log("original");\n');
  const publish = async () => {
    await fs.mkdir(path.join(packageRoot, SANDBOX_NODE_ASSETS), { recursive: true });
    const manifest = await collectBundledSandboxSkills(packageRoot);
    await fs.writeFile(
      path.join(packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST),
      JSON.stringify(manifest),
    );
    bumpSkillsSnapshotVersion({ workspaceDir: workspace });
    return manifest.skills[`skills/${skillDirectory}`]!.revision;
  };
  const revision = await publish();
  vi.spyOn(packageRoots, "resolveOpenClawPackageRoot").mockResolvedValue(packageRoot);
  const admission = vi
    .spyOn(runtimeAdmission, "admitSandboxSkillRuntime")
    .mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
  const pending = vi.fn();
  const bound = vi.fn();
  const selection: {
    contextKey: string;
    backend?: SandboxBackendHandle;
  } = {
    contextKey: "a".repeat(64),
  };
  const config: OpenClawConfig = {
    plugins: { enabled: false },
    skills: { load: { watch: false } },
  };
  const syncOptions = () => ({
    sourceWorkspaceDir: workspace,
    targetWorkspaceDir: target,
    bundledSkillsDir: path.join(packageRoot, "skills"),
    managedSkillsDir: path.join(workspace, ".managed"),
    config,
    readOnlyTarget: true,
    sandboxRuntime: {
      guestSkillsDir: "/workspace/skills",
      contextKey: selection.contextKey,
      backend: selection.backend,
      onPending: pending,
      onSelection: bound,
    },
  });
  const qualify = async (skillFilter?: string[]) => {
    let qualified: SyncedSkillGeneration[] = [];
    const params = syncOptions();
    await syncWorkspaceSkills({
      ...params,
      skillFilter,
      sandboxRuntime: {
        ...params.sandboxRuntime,
        backend: selection.backend ?? guest(),
        onQualified: (rows) => {
          qualified = rows;
        },
      },
    });
    return qualified;
  };
  const sync = (skillFilter?: string[], eligibility?: SkillEligibilityContext) =>
    syncWorkspaceSkills({ ...syncOptions(), skillFilter, eligibility });
  return {
    config,
    packageRoot,
    workspace,
    target,
    skill,
    revision,
    publish,
    admission,
    pending,
    bound,
    selection,
    syncOptions,
    qualify,
    sync,
  };
}

it("cancels a waiting sync immediately without letting retirement pass its publisher", async () => {
  const f = await createFixture();
  const entered = createDeferred();
  const release = createDeferred();
  f.admission.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return { kind: "pending", reason: "Guest unavailable." };
  });
  const publisher = f.sync();
  await Promise.race([entered.promise, publisher]);
  const controller = new AbortController();
  const params = f.syncOptions();
  const waiter = syncWorkspaceSkills({
    ...params,
    sandboxRuntime: { ...params.sandboxRuntime, signal: controller.signal },
  });
  const retired = vi.fn();
  const last = retireWorkspaceSkillGenerations({
    targetWorkspaceDir: f.target,
    qualified: [],
    assertCurrent: () => {},
    retire: async () => {
      retired();
    },
  });
  const reason = new Error("Canceled a waiting turn");
  try {
    const result = waiter.catch((error: unknown) => error);
    controller.abort(reason);
    await expect(Promise.race([result, nextEventLoopTurn()])).resolves.toMatchObject({
      name: "AbortError",
      cause: reason,
    });
    expect(retired).not.toHaveBeenCalled();
    expect(f.admission).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await Promise.all([publisher, last]);
  }
  expect(retired).toHaveBeenCalledTimes(1);
  expect(f.admission).toHaveBeenCalledTimes(1);
});

it("reuses an ordinary copy while admitting and rechecking a packaged sibling", async () => {
  const f = await createFixture();
  await writeSkillFixture(path.join(f.workspace, "skills", "ordinary"), "ordinary", "Plain helper");
  const { sandboxRuntime, ...ordinary } = f.syncOptions();
  const skillsSnapshot = await buildSkillSnapshot(f.workspace, {
    ...ordinary,
    snapshotVersion: getSkillsSnapshotVersion(f.workspace),
  });
  const params = { ...ordinary, skillsSnapshot };
  const initial = await syncWorkspaceSkills(params);
  expect(initial.map((entry) => entry.skillName).toSorted()).toEqual(["demo", "ordinary"]);
  const operations = vi.spyOn(refresh, "syncSkillsFilesystem");
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const admitted = await syncWorkspaceSkills({ ...params, sandboxRuntime });
  expect(admitted.find((entry) => entry.skillName === "demo")?.sourceRevision).toBe(f.revision);
  expect(admitted.find((entry) => entry.skillName === "ordinary")).toEqual(
    initial.find((entry) => entry.skillName === "ordinary"),
  );
  expect(await syncWorkspaceSkills({ ...params, sandboxRuntime })).toEqual(admitted);
  expect(f.admission).toHaveBeenCalledTimes(2);
  const writes = operations.mock.calls.map(([request]) => request.operation);
  expect(writes.filter((operation) => operation === "generation")).toHaveLength(1);
  expect(writes).not.toContain("copy");
  expect(writes).not.toContain("copy-batch");
});

it.skipIf(process.platform === "win32")(
  "keeps ordinary skills available when staging refuses a writable ancestor",
  async () => {
    const f = await createFixture();
    await writeSkillFixture(
      path.join(f.workspace, "skills", "ordinary"),
      "ordinary",
      "Plain helper",
    );
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const originalMode = (await fs.stat(f.target)).mode & 0o777;
    try {
      await fs.chmod(f.target, 0o775);
      const first = await f.sync();
      expect(first.map((entry) => entry.skillName)).toEqual(["ordinary"]);
      expect(f.pending).toHaveBeenCalledWith(expect.stringContaining("file access"), "demo");
      expect(await fs.readFile(first[0]!.readPath, "utf8")).toContain("Plain helper");
    } finally {
      await fs.chmod(f.target, originalMode);
    }
    f.pending.mockClear();
    const restored = await f.sync();
    expect(restored.find((entry) => entry.skillName === "demo")?.sourceRevision).toBe(f.revision);
    expect(f.pending).not.toHaveBeenCalled();
  },
);

it("publishes and upgrades a helper beside ordinary and legacy copies without native moves", async () => {
  const f = await createFixture();
  await writeSkillFixture(path.join(f.workspace, "skills", "ordinary"), "ordinary", "Plain helper");
  const legacy = path.join(f.target, "skills", "demo");
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "helper.py"), "previous helper");
  await fs.writeFile(
    path.join(f.target, "skills", ".openclaw-sync.json"),
    JSON.stringify({
      destinations: { '["demo","demo"]': "demo" },
      skillRootsFingerprint: "old",
      skillsVersion: 0,
      sourceVersion: 0,
    }),
  );
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const native = getFsSafeNativeConfig();
  try {
    configureFsSafeNative({ mode: "off" });
    const first = await f.sync();
    const ordinary = first.find((entry) => entry.skillName === "ordinary")!;
    const demo = first.find((entry) => entry.skillName === "demo")!;
    expect(demo.sourceRevision).toBe(f.revision);
    expect(await fs.readFile(ordinary.readPath, "utf8")).toContain("Plain helper");
    expect(await f.sync()).toEqual(first);
    await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("new version");\n');
    const next = await f.publish();
    expect(next).not.toBe(f.revision);
    const upgraded = await f.sync();
    expect(upgraded).toContainEqual(ordinary);
    const replacement = upgraded.find((entry) => entry.skillName === "demo")!;
    expect(replacement.sourceRevision).toBe(next);
    expect(replacement.readPath).not.toBe(demo.readPath);
    expect(
      await fs.readFile(path.join(path.dirname(replacement.readPath), "helper.mjs"), "utf8"),
    ).toContain("new version");
    expect(
      await fs.readFile(path.join(path.dirname(demo.readPath), "helper.mjs"), "utf8"),
    ).toContain("original");
    expect(await fs.readFile(path.join(legacy, "helper.py"), "utf8")).toBe("previous helper");
    expect(f.pending).not.toHaveBeenCalled();
    configureFsSafeNative(native);
    expect(await f.sync()).toEqual(upgraded);
  } finally {
    configureFsSafeNative(native);
  }
});

it.each([true, false])(
  "keeps selected node-hosted skills in both bound prompts when eligible: %s",
  async (canExec) => {
    const f = await createFixture();
    const local = path.join(f.workspace, "skills", "unselected-local");
    await fs.mkdir(local, { recursive: true });
    await fs.writeFile(
      path.join(local, "SKILL.md"),
      "---\nname: unselected-local\ndescription: Unselected local helper\n---\n",
    );
    const nodeId = "bound-selection-node";
    const remotePath = `node://${nodeId}/skills/remote-report/SKILL.md`;
    recordRemoteSkillNodeInfo({ nodeId, connId: "bound-connection", commands: ["system.run"] });
    replaceRemoteNodeSkills({
      nodeId,
      skills: ["remote-report", "unselected-remote"].map((name) => ({
        name,
        description: `Node helper ${name}`,
        content: `---\nname: ${name}\ndescription: Node helper ${name}\n---\nNode instructions\n`,
      })),
    });
    try {
      f.admission.mockResolvedValue({
        kind: "installed",
        image: "image",
        container: "container",
        family: "node",
        executable: "/usr/bin/node",
      });
      const eligibility = { nodeSkills: { canExec } };
      const usage = await f.sync(["demo", "remote-report"], eligibility);
      expect(usage.map((entry) => entry.skillName).toSorted()).toEqual(
        canExec ? ["demo", "remote-report"] : ["demo"],
      );
      expect(usage.find((entry) => entry.skillName === "remote-report")?.readPath).toBe(
        canExec ? remotePath : undefined,
      );
      await fs.cp(local, path.join(f.target, "skills", "unselected-local"), { recursive: true });
      const sandbox = {
        ...createAgentToolsSandboxContext({
          workspaceDir: f.workspace,
          skillsWorkspaceDir: f.target,
        }),
        skillsSelectionBound: true,
        skillsEligibility: eligibility,
        skillUsagePaths: usage,
      };
      const prompt = await resolveRuntimeSkillsPrompt({
        sandbox,
        skillsAnchorWorkspace: f.workspace,
        config: f.config,
        agentId: "main",
      });
      const embedded = await prepareEmbeddedSkills({
        attempt: { config: f.config },
        effectiveWorkspace: f.workspace,
        sandbox,
        sessionAgentId: "main",
        includeCodeModeSkills: false,
        resolveSkillEnvironment: false,
      });
      for (const text of [prompt.prompt, embedded.skillsPrompt]) {
        expect(text).toContain("Packaged helper");
        expect(text.includes(remotePath)).toBe(canExec);
        expect(text).not.toContain("unselected-local");
        expect(text).not.toContain("unselected-remote");
      }
      await expect(fs.access(path.join(f.target, "skills", "remote-report"))).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
    } finally {
      removeRemoteNodeSkills(nodeId);
    }
  },
);

it.each(["runtime", "embedded"] as const)(
  "preserves collision-resolved node names in the %s bound prompt",
  async (builder) => {
    const f = await createFixture();
    const nodes = ["node-a", "node-b"];
    const selectedNames = ["demo", ...nodes.map((node) => `${node}-report`)];
    f.config.agents = { defaults: { skills: selectedNames } };
    for (const nodeId of nodes) {
      recordRemoteSkillNodeInfo({ nodeId, connId: "bound-connection", commands: ["system.run"] });
      replaceRemoteNodeSkills({
        nodeId,
        skills: [
          {
            name: "report",
            description: `Report from ${nodeId}`,
            content: `---\nname: report\ndescription: Report from ${nodeId}\n---\n# Report`,
          },
        ],
      });
    }
    try {
      f.admission.mockResolvedValue({
        kind: "installed",
        image: "image",
        container: "container",
        family: "node",
        executable: "/usr/bin/node",
      });
      const eligibility = { nodeSkills: { canExec: true } };
      const usage = await f.sync(selectedNames, eligibility);
      expect(usage.map((entry) => entry.skillName).toSorted()).toEqual(selectedNames);
      const sandbox = {
        ...createAgentToolsSandboxContext({
          workspaceDir: f.workspace,
          skillsWorkspaceDir: f.target,
        }),
        skillsSelectionBound: true,
        skillsEligibility: eligibility,
        skillUsagePaths: usage,
      };
      const prompt =
        builder === "runtime"
          ? (
              await resolveRuntimeSkillsPrompt({
                sandbox,
                skillsAnchorWorkspace: f.workspace,
                config: f.config,
                agentId: "main",
              })
            ).prompt
          : (
              await prepareEmbeddedSkills({
                attempt: { config: f.config },
                effectiveWorkspace: f.workspace,
                sandbox,
                sessionAgentId: "main",
                includeCodeModeSkills: false,
                resolveSkillEnvironment: false,
              })
            ).skillsPrompt;
      expect(prompt).toContain("Packaged helper");
      for (const node of nodes) {
        expect(prompt).toContain(`${node}-report`);
        expect(prompt).toContain(`node://${node}/skills/report/SKILL.md`);
      }
    } finally {
      for (const node of nodes) {
        removeRemoteNodeSkills(node);
      }
    }
  },
);

async function seedLegacy(f: Awaited<ReturnType<typeof createFixture>>) {
  const legacy = path.join(f.target, "skills", "demo");
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "helper.py"), 'print("working legacy")\n');
  await fs.writeFile(
    path.join(f.target, "skills", ".openclaw-sync.json"),
    JSON.stringify({
      destinations: { '["demo","demo"]': "demo" },
      skillRootsFingerprint: "old",
      skillsVersion: 0,
      sourceVersion: 0,
    }),
  );
  return legacy;
}

async function seedReleased(f: Awaited<ReturnType<typeof createFixture>>) {
  const legacy = await seedLegacy(f);
  const readPath = path.join(legacy, "SKILL.md");
  const helper = path.join(legacy, "helper.py");
  await fs.writeFile(
    readPath,
    "---\nname: demo\ndescription: Released helper\n---\nRun python3 helper.py.\n",
  );
  const revision = prepareSkillBundle(await readSkillBundleTree(legacy)).revision;
  const manifestPath = path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  manifest.skills["skills/demo"].predecessors = [revision];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  return { readPath, helper, revision, manifest, manifestPath };
}

it.each(["cold", "document", "directory"] as const)(
  "recovers a released helper on the first upgrade without its incoming manifest (%s)",
  async (timing) => {
    const f = await createFixture();
    const { readPath, helper, revision } = await seedReleased(f);
    const document = await fs.readFile(path.join(f.skill, "SKILL.md"));
    const script = await fs.readFile(path.join(f.skill, "helper.mjs"));
    await removePackagedSource(f, timing);
    const probe = vi
      .fn<SandboxBackendHandle["runShellCommand"]>()
      .mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
      .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
    f.selection.backend = guest();
    runtimeAdmission.bindSandboxSkillRuntimeOwner(f.selection.backend, { runRuntimeProbe: probe });
    if (timing === "cold") {
      expect(await f.sync([])).toEqual([]);
      expect(f.pending).not.toHaveBeenCalled();
      expect(f.bound).not.toHaveBeenCalledWith("qualify");
      await fs.access(helper);
    }
    expect(await f.sync()).toEqual([]);
    expect(f.bound).toHaveBeenCalledWith("qualify");
    expect(f.pending).toHaveBeenCalledWith(expect.stringContaining("Packaged"), "demo");
    await fs.access(helper);
    f.pending.mockClear();
    expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
    expect(f.pending).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(f.admission).not.toHaveBeenCalled();
    await fs.mkdir(f.skill, { recursive: true });
    await fs.writeFile(path.join(f.skill, "SKILL.md"), document);
    await fs.writeFile(path.join(f.skill, "helper.mjs"), script);
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockResolvedValue({
      kind: "installed",
      container: "guest",
      family: "node",
      executable: "/bin/node",
    });
    expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
    expect(probe).toHaveBeenCalledTimes(3);
  },
);

it.each(["digest", "skill-key", "claimant", "bundled-root"] as const)(
  "rejects a released helper without a matching packaged slot (%s)",
  async (mismatch) => {
    const f = await createFixture();
    const { helper, readPath } = await seedReleased(f);
    if (mismatch === "digest") {
      await fs.writeFile(helper, "changed");
    } else if (mismatch === "skill-key") {
      const record = path.join(f.target, "skills", ".openclaw-sync.json");
      const manifest = JSON.parse(await fs.readFile(record, "utf8"));
      manifest.destinations = { '["other","demo"]': "demo" };
      await fs.writeFile(record, JSON.stringify(manifest));
    } else if (mismatch === "claimant") {
      const other = path.join(f.workspace, "skills", "demo");
      await fs.mkdir(other, { recursive: true });
      await fs.writeFile(
        path.join(other, "SKILL.md"),
        "---\nname: demo\ndescription: Workspace skill\n---\n",
      );
    }
    await removePackagedSource(f, "cold");
    const probe = vi
      .fn<SandboxBackendHandle["runShellCommand"]>()
      .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
    f.selection.backend = guest();
    runtimeAdmission.bindSandboxSkillRuntimeOwner(f.selection.backend, { runRuntimeProbe: probe });
    const paths = await syncWorkspaceSkills({
      ...f.syncOptions(),
      ...(mismatch === "bundled-root" ? { bundledSkillsDir: f.workspace } : {}),
    });
    if (mismatch === "claimant") {
      expect(paths).toMatchObject([{ skillName: "demo" }]);
      expect(await fs.readFile(paths[0]!.readPath, "utf8")).toContain("Workspace skill");
    } else {
      expect(paths).toEqual([]);
    }
    expect(paths.some((row) => row.readPath === readPath && row.sourceRevision)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  },
);

it("preserves an unowned retirement until each registered guest qualifies its own replacement", async () => {
  const f = await createFixture();
  const { readPath, revision, helper } = await seedReleased(f);
  const a = guest("a-shared");
  const b = guest("b-shared");
  const installed = { kind: "installed", family: "node", executable: "/bin/node" } as const;
  const retire = (qualified: SyncedSkillGeneration[]) =>
    retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      registeredConsumers: [a.runtimeId, b.runtimeId],
      qualified,
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
  f.selection.backend = a;
  f.admission.mockResolvedValue({ ...installed, container: a.runtimeId });
  await f.sync();
  const qualified = await f.qualify();
  expect(qualified).toHaveLength(1);
  const file = path.join(f.target, "skills", ".openclaw-sync.json");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  delete saved.runtime.legacyRetirements[0].consumer;
  await fs.writeFile(file, JSON.stringify(saved));
  await retire(qualified);
  await fs.access(helper);
  await retire(await f.qualify());
  f.selection.contextKey = "b".repeat(64);
  f.selection.backend = undefined;
  f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
  expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
  f.selection.backend = b;
  f.admission.mockResolvedValue({ ...installed, container: b.runtimeId });
  expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
  await retire(await f.qualify());
  await expect(fs.access(helper)).rejects.toMatchObject({ code: "ENOENT" });
});

function installedNodeProbe() {
  return {
    code: 0,
    stdout: Buffer.from(
      JSON.stringify({
        platform: "linux",
        supported: true,
        family: "node",
        executable: "/usr/bin/node",
      }),
    ),
    stderr: Buffer.alloc(0),
  };
}

function prepareUpgrade(
  f: Awaited<ReturnType<typeof createFixture>>,
  workspaceAccess: "ro" | "none" | "rw",
  id = "fixture-mirror",
) {
  const rawSessionKey = "agent:main:upgrade";
  const runShellCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>();
  const backend = { ...guest("existing"), id, runShellCommand };
  const config: OpenClawConfig = {
    ...f.config,
    tools: { exec: { pathPrepend: ["/sandbox/bin"] } },
    agents: {
      defaults: { sandbox: { mode: "all", backend: backend.id, workspaceAccess } },
    },
  };
  const selected = {
    rawSessionKey,
    cfg: resolveSandboxConfigForAgent(config, "main"),
    runtime: resolvePreparedSandboxRuntimeStatus({
      cfg: config,
      sessionKey: rawSessionKey,
      preparedSessionEntry: null,
    }),
  };
  vi.spyOn(sandboxPaths, "resolveSandboxWorkspaceLayoutPaths").mockReturnValue({
    scopeKey: "upgrade",
    agentWorkspaceDir: f.workspace,
    sandboxWorkspaceDir: f.target,
    workspaceDir: workspaceAccess === "rw" ? f.workspace : f.target,
    skillsWorkspaceDir: f.target,
    workspaceSource: workspaceAccess === "rw" ? "agent" : "sandbox",
  });
  const prepare = (lifetime?: DisposableStack) =>
    ensureSandboxWorkspaceLayout(
      { config, workspaceDir: f.workspace, deferRuntimeAdmission: true },
      selected,
      undefined,
      lifetime,
    );
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", path.join(f.packageRoot, "skills"));
  return { backend, prepare, runShellCommand };
}

it.each(
  (["rw", "ro", "none"] as const).flatMap((workspaceAccess) =>
    ["ssh", "fixture-mirror"].map((id) => ({ id, workspaceAccess })),
  ),
)(
  "seeds an approved packaged helper before the first $id $workspaceAccess upload",
  async ({ id, workspaceAccess }) => {
    const f = await createFixture();
    f.admission.mockRestore();
    await fs.appendFile(
      path.join(f.skill, "SKILL.md"),
      "With Python alone use python3 helper.py.\n",
    );
    const helper = 'print("working legacy")\n';
    await fs.writeFile(path.join(f.skill, "helper.py"), helper);
    const revision = await f.publish();
    const { backend, prepare, runShellCommand } = prepareUpgrade(f, workspaceAccess, id);
    const complete = async () => (await prepare()).completeSkillRuntime!(backend);
    try {
      const unapproved = await complete();
      expect(unapproved.skillUsagePaths?.some((row) => row.skillName === "demo")).toBe(false);
      expect(unapproved.skillsPending).toContain("demo");
      const manifestPath = path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      manifest.skills["skills/demo"].predecessors = [revision];
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
      const seeded = await complete();
      const readPath = path.join(f.target, "skills", "demo", "SKILL.md");
      const script = path.join(path.dirname(readPath), "helper.py");
      expect(seeded.skillUsagePaths).toContainEqual(
        expect.objectContaining({ readPath, sourceRevision: revision }),
      );
      expect(seeded.skillsPending).toBeUndefined();
      expect(await fs.readFile(script, "utf8")).toBe(helper);
      expect(await fs.readFile(readPath, "utf8")).toContain("python3 helper.py");
      expect((await prepare()).skillUsagePaths).toEqual(seeded.skillUsagePaths);
      const state = path.join(f.target, "skills", ".openclaw-sync.json");
      const original = await fs.stat(script, { bigint: true });
      await fs.unlink(state);
      expect((await complete()).skillUsagePaths).toEqual(seeded.skillUsagePaths);
      expect((await fs.stat(script, { bigint: true })).ino).toBe(original.ino);
      await fs.unlink(state);
      await fs.chmod(script, 0o600);
      await fs.writeFile(script, "# user changes\n");
      const modified = await complete();
      expect(modified.skillsPending).toContain("demo");
      expect(modified.skillUsagePaths?.some((row) => row.skillName === "demo")).toBe(false);
      expect(await fs.readFile(script, "utf8")).toBe("# user changes\n");
      expect(runShellCommand).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(
  (["rw", "ro", "none"] as const).flatMap((workspaceAccess) =>
    [true, false].map((approved) => ({ workspaceAccess, approved })),
  ),
)(
  "protects a $workspaceAccess workspace across a backend plugin upgrade (approved predecessor: $approved)",
  async ({ workspaceAccess, approved }) => {
    const f = await createFixture();
    f.admission.mockRestore();
    const { helper, readPath, revision } = await seedReleased(f);
    if (!approved) {
      await fs.appendFile(helper, "# locally changed\n");
    }
    const original = await fs.readFile(helper);
    await writeSkillFixture(
      path.join(f.workspace, "skills", "ordinary"),
      "ordinary",
      "Plain helper",
    );
    const { backend, prepare, runShellCommand } = prepareUpgrade(f, workspaceAccess);
    try {
      const layout = await prepare();
      expect(await fs.readFile(helper)).toEqual(original);
      const legacy = await layout.completeSkillRuntime!(backend);
      expect(legacy.skillUsagePaths?.some((row) => row.skillName === "ordinary")).toBe(true);
      const choice = legacy.skillUsagePaths?.find((row) => row.skillName === "demo");
      if (approved) {
        expect(choice).toMatchObject({ readPath, sourceRevision: revision });
        expect(legacy.skillsPending).toBeUndefined();
      } else {
        expect(choice).toBeUndefined();
        expect(legacy.skillsPending).toContain("Update the sandbox backend plugin");
      }
      const runCommand = vi
        .fn<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["runCommand"]>()
        .mockResolvedValue(installedNodeProbe());
      const next = await prepare();
      const upgraded = await next.completeSkillRuntime!({
        ...backend,
        skillRuntimeTransport: { prepare: vi.fn(async () => {}), runCommand },
      });
      expect(runCommand.mock.calls[0]?.[1]).toContain("/sandbox/bin");
      const current = upgraded.skillUsagePaths?.find((row) => row.skillName === "demo");
      expect(current?.sourceRevision).toBe(f.revision);
      expect(await fs.readFile(current!.readPath, "utf8")).toContain("'/usr/bin/node'");
      expect(await fs.readFile(helper)).toEqual(original);
      expect(runShellCommand).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

async function packagedModelUsage() {
  const f = await createFixture("model-usage");
  f.admission.mockRestore();
  await fs.unlink(path.join(f.skill, "helper.mjs"));
  await fs.cp(path.resolve(import.meta.dirname, "../../../skills/model-usage"), f.skill, {
    recursive: true,
  });
  const released = new Map([
    ["skills/model-usage", { revisions: [], helpers: ["scripts/model_usage.py"] }],
  ]);
  const manifest = await collectBundledSandboxSkills(f.packageRoot, released);
  const record = manifest.skills["skills/model-usage"]!;
  expect(record.predecessors).toContain(record.revision);
  await fs.writeFile(
    path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST),
    JSON.stringify(manifest),
  );
  bumpSkillsSnapshotVersion({ workspaceDir: f.workspace });
  const bin = await fixture.createDir("bin");
  await fs.writeFile(path.join(bin, "codexbar"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("PATH", [bin, process.env.PATH].join(path.delimiter));
  return { f, record };
}

it.skipIf(process.platform === "win32").each([
  ["docker", "ro", true],
  ["podman", "none", false],
  ["openshell", "rw", false],
  ["openshell", "none", true],
  ["ssh", "rw", true],
  ["ssh", "ro", false],
  ["ssh", "none", false],
] as const)(
  "keeps the packaged Python report in the first ordinary %s %s turn (retry %s)",
  async (id, workspaceAccess, retry) => {
    const { f, record } = await packagedModelUsage();
    const { backend, prepare, runShellCommand } = prepareUpgrade(f, workspaceAccess, id);
    let available = !retry;
    const publish = vi
      .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["publish"]>>()
      .mockResolvedValue("verified");
    const mounted = id === "docker" || id === "podman";
    const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async ({ script, stdin }) => {
      const ready = available && String(stdin ?? script).includes("for name in python3 python");
      return {
        code: ready ? 0 : 3,
        stdout: Buffer.from(ready ? "ready" : ""),
        stderr: Buffer.alloc(0),
      };
    });
    const start = vi
      .fn<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["prepare"]>()
      .mockResolvedValue(undefined);
    if (mounted) {
      runtimeAdmission.bindSandboxSkillRuntimeOwner(backend, { runRuntimeProbe: runCommand });
    }
    const complete = async () =>
      (await prepare()).completeSkillRuntime!(
        mounted
          ? backend
          : {
              ...backend,
              skillRuntimeTransport: { prepare: start, runCommand, publish },
            },
      );
    const render = (selected: Awaited<ReturnType<typeof complete>>) =>
      resolveRuntimeSkillsPrompt({
        sandbox: {
          ...createAgentToolsSandboxContext({
            workspaceDir: f.workspace,
            skillsWorkspaceDir: f.target,
            workspaceAccess,
            containerWorkdir: "/workspace",
          }),
          ...selected,
          backendId: id,
        },
        skillsAnchorWorkspace: f.workspace,
        config: f.config,
        agentId: "main",
      });
    try {
      if (id === "openshell" && workspaceAccess === "rw") {
        const legacy = await (await prepare()).completeSkillRuntime!(backend);
        const { prompt } = await render(legacy);
        expect(prompt).toContain("/workspace/.openclaw/sandbox-skills/skills/model-usage/SKILL.md");
        expect(legacy.skillsPending).toBeUndefined();
        expect(runShellCommand).not.toHaveBeenCalled();
        await expect(
          fs.access(path.join(f.workspace, "skills", "model-usage")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
      if (retry) {
        const missing = await complete();
        expect(missing.skillsPending).toContain("model-usage");
        expect(publish).not.toHaveBeenCalled();
        expect(missing.skillUsagePaths?.some((row) => row.skillName === "model-usage")).toBe(false);
        available = true;
        start.mockClear();
        runCommand.mockClear();
      }
      const selected = await complete();
      expect(selected.skillsPending).toBeUndefined();
      expect(selected.skillsSelectionBound).toBe(true);
      const usage = selected.skillUsagePaths?.find((row) => row.skillName === "model-usage");
      expect(usage?.sourceRevision).toBe(record.revision);
      const folder = path.dirname(usage!.readPath);
      const { destination, files, signal } = mounted
        ? {
            destination: path.basename(folder),
            files: prepareSkillBundle(await readSkillBundleTree(folder)).files,
            signal: runCommand.mock.calls[0]![0].signal,
          }
        : publish.mock.calls[0]![0];
      expect(usage?.readPath).toBe(path.join(f.target, "skills", destination, "SKILL.md"));
      expect(files.some((file) => file.path === "scripts/model_usage.py")).toBe(true);
      const guide = files.find((file) => file.path === "SKILL.md")!;
      expect(Buffer.from(guide.bytes).toString()).toContain(
        'python3 -I -B "{baseDir}/scripts/model_usage.py"',
      );
      expect(runCommand.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(start).toHaveBeenCalledTimes(mounted ? 0 : 2);
      if (mounted) {
        expect(publish).not.toHaveBeenCalled();
        await expect(
          fs.access(path.join(f.workspace, "skills", "model-usage")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(start.mock.calls.every(([value]) => value === signal)).toBe(true);
      expect(runCommand.mock.calls.every(([options]) => options.signal === signal)).toBe(true);
      const prompt = await render(selected);
      expect(prompt.prompt).toContain("/workspace/");
      expect(prompt.prompt).toContain("/skills/" + destination + "/SKILL.md");
      expect(prompt.prompt).not.toContain(f.packageRoot);
      expect((await prepare()).skillUsagePaths).toEqual(selected.skillUsagePaths);
      expect(runShellCommand).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("shares a single interpreter deadline after the initial workspace copy", async () => {
  const f = await createFixture();
  f.admission.mockRestore();
  const { revision } = await seedReleased(f);
  const caller = new AbortController();
  const budget = vi.spyOn(runtimeAdmission, "createSkillRuntimeBudget");
  const prepare = vi.fn(async (_signal?: AbortSignal) => {});
  const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async ({ stdin }) =>
    String(stdin).includes("for name in python3 python")
      ? { code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) }
      : { code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
  );
  f.selection.backend = {
    ...guest("managed-guest"),
    id: "ssh",
    skillRuntimeTransport: { initialWorkspaceCopy: true, prepare, runCommand },
  };
  const options = f.syncOptions();
  const [working] = await syncWorkspaceSkills({
    ...options,
    readOnlyTarget: false,
    sandboxRuntime: { ...options.sandboxRuntime, signal: caller.signal },
  });
  expect(working?.sourceRevision).toBe(revision);
  expect(prepare).toHaveBeenCalledWith(caller.signal);
  expect(prepare).toHaveBeenCalledBefore(budget);
  expect(budget).toHaveBeenCalledExactlyOnceWith(caller.signal);
  expect(runCommand).toHaveBeenCalledTimes(2);
  const probe = runCommand.mock.calls[0]![0].signal;
  expect(probe).toBeInstanceOf(AbortSignal);
  expect(probe).not.toBe(caller.signal);
  expect(runCommand.mock.calls[1]![0].signal).toBe(probe);
});

it.each(
  ["python", "node"].flatMap((previous) =>
    ["storage", "deadline", "cancel", "edited"].map((failure) => ({ previous, failure })),
  ),
)(
  "protects the verified $previous selection during a guest upgrade ($failure)",
  async ({ previous, failure }) => {
    const f = await createFixture();
    f.admission.mockRestore();
    if (previous === "python") {
      await seedReleased(f);
    }
    let hasNode = previous === "node";
    const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async ({ stdin }) => {
      if (String(stdin).includes("for name in python3 python")) {
        return { code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) };
      }
      return hasNode
        ? installedNodeProbe()
        : { code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    const publish = vi
      .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["publish"]>>()
      .mockResolvedValue("verified");
    const backend = {
      ...guest("managed-guest"),
      id: "managed",
      skillRuntimeTransport: { prepare: vi.fn(async () => {}), runCommand, publish },
    };
    const caller = new AbortController();
    const sync = () => {
      const options = f.syncOptions();
      return syncWorkspaceSkills({
        ...options,
        readOnlyTarget: false,
        sandboxRuntime: { ...options.sandboxRuntime, signal: caller.signal },
      });
    };
    f.selection.backend = backend;
    const [working] = await sync();
    const accepted = publish.mock.calls[0]![0];
    expect(working?.readPath).toBe(path.join(f.target, "skills", accepted.destination, "SKILL.md"));
    let nextRevision = f.revision;
    if (previous === "node") {
      await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("upgrade");\n');
      nextRevision = await f.publish();
    }
    hasNode = true;
    const deadline = new AbortController();
    const budget = vi.spyOn(runtimeAdmission, "createSkillRuntimeBudget").mockReturnValueOnce({
      signal: AbortSignal.any([caller.signal, deadline.signal]),
      timeoutMs: 30_000,
    });
    publish.mockImplementation(async ({ destination, signal }) => {
      signal.throwIfAborted();
      if (destination === accepted.destination) {
        return failure === "edited" ? "occupied" : "verified";
      }
      if (failure === "storage") {
        throw new Error("guest storage full");
      }
      if (failure === "cancel") {
        caller.abort(new Error("session ended"));
      } else {
        deadline.abort(new DOMException("admission expired", "TimeoutError"));
      }
      signal.throwIfAborted();
      throw new Error("unexpected replacement budget");
    });
    if (failure === "cancel") {
      await expect(sync()).rejects.toThrow("session ended");
    } else {
      expect(await sync()).toEqual(failure === "edited" ? [] : [working]);
    }
    expect(budget).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.calls[1]![0].files).toEqual(accepted.files);
    const rejected = publish.mock.calls[2]![0];
    expect(rejected.destination).not.toBe(accepted.destination);
    expect(rejected.signal).toBe(publish.mock.calls[1]![0].signal);
    expect(rejected.signal.aborted).toBe(failure !== "storage");
    const state = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    if (failure === "edited") {
      expect(state.runtime.selections).toMatchObject([{ destination: null }]);
      expect(f.pending).toHaveBeenCalled();
      return;
    }
    expect(state.runtime.selections).toMatchObject([{ destination: accepted.destination }]);
    expect(JSON.stringify(state.runtime)).not.toContain(rejected.destination);
    if (failure === "cancel") {
      return;
    }
    if (failure === "storage") {
      expect(await f.qualify()).toEqual([]);
    }
    f.selection.backend = undefined;
    expect(await sync()).toEqual([working]);
    expect(f.pending).not.toHaveBeenCalled();

    publish.mockResolvedValue("verified");
    f.selection.backend = backend;
    const [upgraded] = await sync();
    expect(upgraded?.sourceRevision).toBe(nextRevision);
    expect(upgraded?.readPath).not.toBe(working?.readPath);
    expect(publish.mock.calls.at(-1)![0].destination).toBe(rejected.destination);
  },
);
it.each(
  ["mounted", "remote"].flatMap((target) =>
    ["python", "node", "released"].flatMap((selected) =>
      (selected === "released"
        ? ["discovery", "verification"]
        : ["discovery", "verification", "cancel"]
      ).map((phase) => ({ target, selected, phase })),
    ),
  ),
)(
  "checks the selected $selected report before $target discovery ($phase)",
  async ({ target, selected, phase }) => {
    const f = await createFixture();
    f.admission.mockRestore();
    const released = selected === "node" ? undefined : await seedReleased(f);
    const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
    const firstUpgrade = selected === "released";
    const startup = firstUpgrade ? await f.sync() : undefined;
    if (startup) {
      expect(startup).toMatchObject([
        { readPath: released!.readPath, sourceRevision: released!.revision },
      ]);
      const initial = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(initial.destinations).toEqual({ '["demo","demo"]': "demo" });
      expect(initial.runtime?.selections ?? []).toEqual([]);
    }
    const remote = target === "remote";
    const backend = guest();
    const caller = new AbortController();
    const deadline = new AbortController();
    const publish = vi
      .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["publish"]>>()
      .mockResolvedValue("verified");
    const probes: string[] = [];
    let testing = false;
    const probe = vi.fn<SandboxBackendHandle["runShellCommand"]>(
      async ({ script, stdin, signal }) => {
        const input = String(stdin ?? script);
        const python = input.includes("for name in python3 python");
        const discovery = input.includes("for name in node bun");
        if (testing) {
          probes.push(python ? "python" : discovery ? "search" : "node");
          if (phase === "cancel" && discovery) {
            caller.abort(new Error("user stopped sync"));
          } else if (
            (phase === "verification" && !discovery) ||
            (phase === "discovery" && discovery)
          ) {
            deadline.abort(new DOMException("admission expired", "TimeoutError"));
          }
          signal?.throwIfAborted();
        }
        if (python) {
          return { code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) };
        }
        return selected === "node"
          ? installedNodeProbe()
          : { code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    );
    if (remote) {
      f.selection.backend = {
        ...backend,
        id: "openshell",
        skillRuntimeTransport: { prepare: async () => {}, runCommand: probe, publish },
      };
    } else {
      runtimeAdmission.bindSandboxSkillRuntimeOwner(backend, { runRuntimeProbe: probe });
      f.selection.backend = backend;
    }
    const sync = () => {
      const options = f.syncOptions();
      return syncWorkspaceSkills({
        ...options,
        readOnlyTarget: !remote,
        sandboxRuntime: { ...options.sandboxRuntime, signal: caller.signal },
      });
    };
    const live = f.selection.backend;
    const [working] = startup ?? (await sync());
    expect(working).toBeDefined();
    publish.mockClear();
    testing = true;
    const budget = vi.spyOn(runtimeAdmission, "createSkillRuntimeBudget").mockReturnValueOnce({
      signal: AbortSignal.any([caller.signal, deadline.signal]),
      timeoutMs: 30_000,
    });
    if (phase === "cancel") {
      await expect(sync()).rejects.toThrow("user stopped sync");
    } else {
      expect(await sync()).toEqual(phase === "verification" ? [] : [working]);
    }
    expect(budget).toHaveBeenCalledTimes(1);
    const runtime = released ? "python" : "node";
    expect(probes).toEqual(phase === "verification" ? [runtime] : [runtime, "search"]);
    expect(publish).toHaveBeenCalledTimes(remote && phase !== "verification" ? 1 : 0);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const destination = path.basename(path.dirname(working!.readPath));
    expect(manifest.runtime.selections).toMatchObject([
      { destination: phase === "verification" ? null : destination },
    ]);
    if (phase !== "cancel") {
      f.selection.backend = undefined;
      expect(await sync()).toEqual(phase === "verification" ? [] : [working]);
    }
    if (phase === "verification" && firstUpgrade) {
      f.selection.backend = live;
      probes.length = 0;
      await sync();
      expect(probes[0]).toBe("search");
    }
  },
);

type PublishSkill = NonNullable<
  NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["publish"]
>;

type VerifySkill = NonNullable<
  NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["verify"]
>;

function pythonOnlyRemote(
  f: Awaited<ReturnType<typeof createFixture>>,
  publish: PublishSkill,
  verify?: VerifySkill,
) {
  const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async ({ stdin }) => {
    const available = String(stdin).includes("for name in python3 python");
    return {
      code: available ? 0 : 3,
      stdout: Buffer.from(available ? "ready" : ""),
      stderr: Buffer.alloc(0),
    };
  });
  f.selection.backend = {
    ...guest("managed-guest"),
    id: "openshell",
    skillRuntimeTransport: { prepare: async () => {}, runCommand, publish, verify },
  };
  return () => syncWorkspaceSkills({ ...f.syncOptions(), readOnlyTarget: false });
}

it.each(["verified", "occupied", "changed", "expired"])(
  "rechecks a released report without uploading twice on the first turn (%s)",
  async (outcome) => {
    const f = await createFixture();
    f.admission.mockRestore();
    const released = await seedReleased(f);
    const initial = await f.sync();
    expect(initial).toMatchObject([
      { readPath: released.readPath, sourceRevision: released.revision },
    ]);
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.runtime?.selections ?? []).toEqual([]);
    const deadline = new AbortController();
    const budget = vi.spyOn(runtimeAdmission, "createSkillRuntimeBudget").mockReturnValueOnce({
      signal: deadline.signal,
      timeoutMs: 30_000,
    });
    const publish = vi.fn<PublishSkill>(async () => {
      if (outcome === "changed") {
        await fs.appendFile(released.helper, "# changed\n");
      } else if (outcome === "expired") {
        deadline.abort(new DOMException("admission expired", "TimeoutError"));
      }
      throw new Error("confirmation lost");
    });
    const verify = vi.fn<VerifySkill>().mockResolvedValue(outcome !== "occupied");
    const sync = pythonOnlyRemote(f, publish, verify);
    f.pending.mockClear();
    const expected = outcome === "verified" ? initial : [];
    expect(await sync()).toEqual(expected);
    expect(budget).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    if (outcome === "changed" || outcome === "expired") {
      expect(verify).not.toHaveBeenCalled();
    } else {
      expect(verify).toHaveBeenCalledOnce();
      expect(verify.mock.calls[0]![0]).toEqual(publish.mock.calls[0]![0]);
    }
    expect(f.pending).toHaveBeenCalledTimes(outcome === "verified" ? 0 : 1);
    f.selection.backend = undefined;
    expect(await sync()).toEqual(expected);
  },
);

it("rechecks a selected remote report after losing its initial confirmation", async () => {
  const f = await createFixture();
  f.admission.mockRestore();
  const released = await seedReleased(f);
  const publish = vi.fn<PublishSkill>().mockResolvedValue("verified");
  const sync = pythonOnlyRemote(f, publish);
  const initial = await sync();
  expect(initial).toMatchObject([
    { sourceRevision: released.revision, readPath: released.readPath },
  ]);

  publish.mockClear().mockRejectedValueOnce(new Error("confirmation lost"));
  f.pending.mockClear();
  expect(await sync()).toEqual(initial);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls[1]![0]).toEqual(publish.mock.calls[0]![0]);
  expect(f.pending).not.toHaveBeenCalled();

  publish.mockClear().mockRejectedValue(new Error("guest unavailable"));
  expect(await sync()).toEqual([]);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(f.pending).toHaveBeenCalled();
});

it("relocates a released Python report after interrupted guest uploads without reclaiming occupied paths", async () => {
  const f = await createFixture();
  f.admission.mockRestore();
  const released = await seedReleased(f);
  const preserved = new Map<string, string>();
  let restored = false;
  const publish = vi.fn<PublishSkill>(async ({ destination }) => {
    if (preserved.has(destination)) {
      return "occupied";
    }
    if (!restored) {
      preserved.set(destination, "partial");
      throw new Error("upload interrupted after directory creation");
    }
    return "verified";
  });
  const sync = pythonOnlyRemote(f, publish);
  expect(await sync()).toEqual([]);
  expect(publish).toHaveBeenCalledTimes(1);
  const first = publish.mock.calls[0]![0];
  expect(await sync()).toEqual([]);
  expect(preserved.size).toBe(2);
  restored = true;
  f.pending.mockClear();
  const [usage] = await sync();
  const last = publish.mock.calls.at(-1)![0];
  expect(last.files).toEqual(first.files);
  expect(last.files.map((file) => file.path)).toContain("helper.py");
  expect(preserved.has(last.destination)).toBe(false);
  expect(usage).toMatchObject({
    readPath: path.join(f.target, "skills", last.destination, "SKILL.md"),
    sourceRevision: released.revision,
  });
  expect(await fs.readFile(usage!.readPath)).toEqual(await fs.readFile(released.readPath));
  expect(f.pending).not.toHaveBeenCalled();
  expect(await sync()).toEqual([usage]);
  expect(publish.mock.calls.at(-1)![0].destination).toBe(last.destination);
  f.selection.backend = undefined;
  expect(await sync()).toEqual([usage]);
  expect([...preserved.values()]).toEqual(["partial", "partial"]);
});

it("keeps a released remote helper until the guest can run the replacement", async () => {
  const f = await createFixture();
  f.admission.mockRestore();
  const { helper, revision, readPath } = await seedReleased(f);
  const runShellCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>();
  const prepare = vi.fn(async () => {});
  const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>();
  const publish = vi
    .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["publish"]>>()
    .mockResolvedValue("verified");
  const backend = {
    ...guest("managed-guest"),
    id: "managed",
    runShellCommand,
    skillRuntimeTransport: { prepare, runCommand, publish },
  };
  const sync = () => syncWorkspaceSkills({ ...f.syncOptions(), readOnlyTarget: false });
  await sync();
  expect(f.bound).toHaveBeenCalledWith("qualify");
  await fs.access(helper);
  f.selection.backend = backend;
  runCommand.mockImplementation(async ({ script, stdin }) => {
    expect(script).toBe("exec /bin/sh -s");
    expect(stdin).toContain("imagePath=$PATH");
    const legacy = String(stdin).includes("for name in python3 python");
    return {
      code: legacy ? 0 : 3,
      stdout: Buffer.from(legacy ? "ready" : ""),
      stderr: Buffer.alloc(0),
    };
  });
  f.pending.mockClear();
  expect(await sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
  expect(f.pending).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledBefore(runCommand);
  expect(runShellCommand).not.toHaveBeenCalled();
  expect(publish.mock.calls[0]?.[0].destination).toBe(path.basename(path.dirname(readPath)));
  expect(publish.mock.calls[0]?.[0].files.map((file) => file.path)).toContain("helper.py");
  runCommand.mockResolvedValue(installedNodeProbe());
  publish
    .mockRejectedValueOnce(new Error("remote destination has other files"))
    .mockRejectedValueOnce(new Error("lost plugin checkpoint"));
  for (const attempt of ["conflicting destination", "lost plugin checkpoint"]) {
    expect(await sync(), attempt).toEqual([]);
    expect(f.pending).toHaveBeenCalledWith(expect.stringContaining("remote workspace"), "demo");
    expect(await fs.readFile(helper, "utf8")).toBeTruthy();
    f.pending.mockClear();
  }
  const [current] = await sync();
  expect(current?.sourceRevision).toBe(f.revision);
  const delivered = publish.mock.calls.at(-1)![0];
  expect(delivered.destination).toBe(path.basename(path.dirname(current!.readPath)));
  expect(delivered.destination).toBe(publish.mock.calls[1]![0].destination);
  expect(delivered.files.find((file) => file.path === "SKILL.md")?.bytes).toEqual(
    await fs.readFile(current!.readPath),
  );
  expect(f.pending).not.toHaveBeenCalled();
  expect(await fs.readFile(current!.readPath, "utf8")).toContain("'/usr/bin/node'");
  publish.mockResolvedValueOnce("occupied");
  const [recovered] = await sync();
  expect(recovered?.readPath).not.toBe(current!.readPath);
  expect(recovered?.sourceRevision).toBe(current!.sourceRevision);
  expect(publish.mock.calls.at(-2)![0].destination).toBe(delivered.destination);
  const relocated = publish.mock.calls.at(-1)![0];
  expect(relocated.destination.startsWith(delivered.destination + "-")).toBe(true);
  expect(relocated.destination.slice(delivered.destination.length + 1)).toMatch(/^[a-f0-9-]{36}$/u);
  expect(recovered!.readPath).toBe(
    path.join(f.target, "skills", relocated.destination, "SKILL.md"),
  );
  expect(relocated.files).toEqual(delivered.files);
  expect(await fs.readFile(current!.readPath)).toEqual(await fs.readFile(recovered!.readPath));
  expect(await sync()).toMatchObject([{ readPath: recovered!.readPath }]);
  expect(f.pending).not.toHaveBeenCalled();
  await fs.access(helper);
  expect(runShellCommand).not.toHaveBeenCalled();
});

describe("registered guests upgrading a released workspace", () => {
  useSandboxRegistryState("sandbox-released-peers-");

  it.skipIf(process.platform === "win32").each([
    ["node", "disable", "ro"],
    ["node", "allowlist", "none"],
    ["node", "rollback", "ro"],
    ["python", "rollback", "none"],
    ["python", "disable", "none"],
    ["python", "allowlist", "ro"],
    ["python", "upgrade", "none"],
    ["relocated", "upgrade", "ro"],
    ["existing", "disable", "ro"],
  ] as const)(
    "retires a direct %s guest copy on %s with %s access",
    async (initial, change, access) => {
      try {
        const { f } = await packagedModelUsage();
        const { backend, prepare } = prepareUpgrade(f, access, "openshell");
        const receipt = "e".repeat(64) + "-" + "f".repeat(64);
        const published = new Map<string, string>();
        const publish = vi.fn<PublishSkill>().mockResolvedValue("verified");
        if (initial === "relocated") {
          publish.mockResolvedValueOnce("occupied");
        }
        if (initial !== "existing") {
          publish.mockImplementationOnce(async ({ destination, checkpoint }) => {
            await checkpoint!();
            published.set(destination, receipt);
            return "verified" as const;
          });
        }
        const retire = vi
          .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["retire"]>>()
          .mockRejectedValueOnce(new Error("disconnected before removal"))
          .mockImplementation(async ({ destination }) => {
            published.delete(destination);
          });
        let node = initial === "node";
        const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async ({ stdin }) => {
          if (node) {
            return installedNodeProbe();
          }
          const python = String(stdin).includes("for name in python3 python");
          return {
            code: python ? 0 : 3,
            stdout: Buffer.from(python ? "ready" : ""),
            stderr: Buffer.alloc(0),
          };
        });
        await updateRegistry({
          containerName: backend.runtimeId,
          backendId: backend.id,
          sessionKey: "upgrade",
          workspaceDir: f.target,
          image: "managed",
          createdAtMs: 1,
          lastUsedAtMs: 1,
        });
        vi.spyOn(persistent, "hasSandboxPersistentExecCustody").mockResolvedValue(false);
        const turn = async (publicationScope = "original") => {
          using lifetime = new DisposableStack();
          const setup = lifetime.adopt(retainSandboxContainerUsage("upgrade"), (release) =>
            release(),
          );
          const layout = await prepare(lifetime);
          const result = layout.completeSkillRuntime
            ? await layout.completeSkillRuntime(
                {
                  ...backend,
                  configLabel: "managed",
                  skillRuntimeTransport: {
                    prepare: async () => {},
                    runCommand,
                    publish,
                    listPublished: async () =>
                      publicationScope === "original" ? new Map(published) : new Map(),
                    retire,
                    publicationScope,
                  },
                },
                setup,
              )
            : layout;
          return result.skillUsagePaths?.find((row) => row.skillName === "model-usage");
        };
        const previous = await turn();
        const original = publish.mock.calls.at(-1)![0];
        expect(previous?.readPath).toBe(
          path.join(f.target, "skills", original.destination, "SKILL.md"),
        );
        expect(await fs.readFile(previous!.readPath, "utf8")).toContain(
          node ? "'/usr/bin/node'" : "python3 -I -B",
        );
        if (initial === "relocated") {
          expect(original.destination).not.toBe(publish.mock.calls[0]![0].destination);
        }
        publish.mockClear();
        if (change === "rollback") {
          const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
          const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
          expect(manifest.runtime.guestCopies[0]).not.toHaveProperty("receipt");
          delete manifest.runtime;
          manifest.destinations = {};
          await fs.rm(path.dirname(previous!.readPath), { recursive: true });
          await fs.writeFile(manifestPath, JSON.stringify(manifest));
        }
        if (change === "upgrade") {
          node = true;
          const current = await turn();
          expect(await fs.readFile(current!.readPath, "utf8")).toContain("'/usr/bin/node'");
          expect(current!.readPath).not.toBe(previous!.readPath);
        } else {
          if (change === "disable" || (change === "rollback" && node)) {
            f.config.skills!.entries = { "model-usage": { enabled: false } };
          } else {
            f.config.skills!.allowBundled = ["elsewhere"];
          }
          expect(await turn("other gateway")).toBeUndefined();
          expect(publish).not.toHaveBeenCalled();
        }
        expect(retire).not.toHaveBeenCalled();
        if (initial !== "existing") {
          const check = async () => {
            const current = await turn();
            if (change === "upgrade") {
              expect(await fs.readFile(current!.readPath, "utf8")).toContain("'/usr/bin/node'");
            } else {
              expect(current).toBeUndefined();
              expect(publish).not.toHaveBeenCalled();
            }
          };
          await check();
          expect(retire).toHaveBeenCalledOnce();
          if (change !== "rollback") {
            await fs.access(previous!.readPath);
          }
          await check();
          expect(retire).toHaveBeenCalledTimes(2);
          for (const [call] of retire.mock.calls) {
            expect(call).toMatchObject({ destination: original.destination, receipt });
            expect(call).not.toHaveProperty("files");
          }
          await check();
          expect(retire).toHaveBeenCalledTimes(2);
        }
        await expect(fs.access(previous!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["edited", "missing", "disconnected", "swapped", "changed", "lost-reply"] as const)(
    "retires independent guest copies around a deferred %s copy",
    async (fault) => {
      const f = await createFixture();
      const receipts = new Map<string, string>();
      const retired: string[] = [];
      let blocked: string | undefined;
      const backend: SandboxBackendHandle = {
        ...guest("guest-copies"),
        skillRuntimeTransport: {
          publicationScope: "gateway",
          prepare: async () => {},
          runCommand: vi.fn(),
          listPublished: async () => new Map(receipts),
          publish: async ({ destination, checkpoint }) => {
            if (receipts.has(destination)) {
              return "verified";
            }
            await checkpoint!();
            const created = "a".repeat(64) + "-" + String(receipts.size).repeat(64);
            receipts.set(destination, created);
            return "verified";
          },
          retire: async ({ destination, receipt }) => {
            if (destination === blocked) {
              throw new Error("disconnected");
            }
            expect(receipt).toBe(receipts.get(destination));
            if (destination === middle) {
              if (fault === "swapped") {
                await fs.rename(path.dirname(file), saved);
                await fs.cp(saved, path.dirname(file), { recursive: true });
              } else if (fault === "changed") {
                await fs.rm(file);
                await fs.writeFile(file, "operator edit", { flag: "wx", mode });
              }
            }
            receipts.delete(destination);
            retired.push(destination);
          },
        },
      };
      f.selection.backend = backend;
      f.admission.mockResolvedValue({
        kind: "installed",
        container: backend.runtimeId,
        family: "node",
        executable: "/bin/node",
      });
      for (const revision of [1, 2, 3]) {
        await fs.writeFile(path.join(f.skill, "helper.mjs"), `console.log(${revision});\n`);
        await f.publish();
        expect(await f.sync()).toHaveLength(1);
      }
      expect(receipts.size).toBe(3);
      const [first, middle, last] = [...receipts.keys()];
      const root = path.join(f.target, "skills");
      const file = path.join(root, middle!, "SKILL.md");
      const saved = path.join(f.target, "original");
      const inFlight = fault === "swapped" || fault === "changed";
      const bytes = await fs.readFile(file);
      const mode = (await fs.stat(file)).mode & 0o777;
      f.config.skills!.entries = { demo: { enabled: false } };
      expect(await f.sync()).toEqual([]);
      if (fault === "disconnected" || fault === "lost-reply") {
        blocked = middle;
      } else if (!inFlight) {
        await fs.rm(file);
        if (fault === "edited") {
          await fs.writeFile(file, "operator edit", { flag: "wx", mode });
        }
      }
      const cleanup = (publicationScope: string) =>
        retireWorkspaceSkillGenerations({
          qualified: [],
          targetWorkspaceDir: f.target,
          managedRemote: {
            ...backend,
            skillRuntimeTransport: { ...backend.skillRuntimeTransport!, publicationScope },
          },
          assertCurrent: () => {},
          retire: async (run) => run(() => {}),
        });
      await cleanup("");
      expect(retired).toEqual([]);
      await cleanup("gateway");
      const order = blocked ? [first, last, middle] : [first, middle, last];
      expect(retired).toEqual(blocked ? [first, last] : order);
      if (fault === "lost-reply") {
        blocked = undefined;
        await fs.rename(path.dirname(file), saved);
        await fs.cp(saved, path.dirname(file), { recursive: true });
        await cleanup("gateway");
        expect(retired).toEqual(order);
      }
      const manifest = JSON.parse(
        await fs.readFile(path.join(root, ".openclaw-sync.json"), "utf8"),
      );
      expect(manifest.runtime.guestCopies).toEqual([
        expect.objectContaining({ destination: middle, ...(blocked ? {} : { retired: true }) }),
      ]);
      expect(manifest.runtime.guestCopies[0]).not.toHaveProperty("receipt");
      expect([...receipts.keys()]).toEqual(blocked ? [middle] : []);
      await fs.access(path.dirname(file));
      for (const completed of [first, last]) {
        await expect(fs.access(path.join(root, completed!))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      if (inFlight) {
        await cleanup("gateway");
        expect(retired).toEqual(order);
      }
      if (fault === "swapped" || fault === "lost-reply") {
        expect(await fs.readFile(file)).toEqual(bytes);
        await fs.rm(path.dirname(file), { recursive: true });
        await fs.rename(saved, path.dirname(file));
      }
      if (fault === "edited" || fault === "changed") {
        expect(await fs.readFile(file, "utf8")).toBe("operator edit");
        await fs.rm(file);
      }
      if (fault !== "disconnected" && fault !== "swapped" && fault !== "lost-reply") {
        await fs.writeFile(file, bytes, { flag: "wx", mode });
      }
      blocked = undefined;
      await cleanup("gateway");
      await cleanup("gateway");
      expect(retired).toEqual(order);
      await expect(fs.access(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["before", "after"])(
    "recovers an unacknowledged guest publication lost %s activation",
    async (when) => {
      const f = await createFixture();
      const receipt = "e".repeat(64) + "-" + "f".repeat(64);
      const fresh = "a".repeat(64) + "-" + "b".repeat(64);
      const published = new Map<string, string>();
      const publish = vi
        .fn<PublishSkill>()
        .mockImplementation(async (request) => {
          if (when === "after") {
            return "verified" as const;
          }
          await request.checkpoint!();
          published.set(request.destination, fresh);
          return "verified" as const;
        })
        .mockImplementationOnce(async (request) => {
          await request.checkpoint!();
          published.set(request.destination, receipt);
          throw new Error(`lost ${when} guest activation`);
        });
      const retire = vi.fn(async ({ destination }: { destination: string }) => {
        published.delete(destination);
      });
      const managedRemote = {
        ...guest("guest-activation"),
        skillRuntimeTransport: {
          publicationScope: "gateway",
          prepare: async () => {},
          runCommand: vi.fn(),
          publish,
          listPublished: async () => new Map(published),
          retire,
        },
      };
      f.selection.backend = managedRemote;
      f.admission.mockResolvedValue({
        kind: "installed",
        container: managedRemote.runtimeId,
        family: "node",
        executable: "/bin/node",
      });
      expect(await f.sync()).toEqual([]);
      const { destination } = publish.mock.calls[0]![0];
      const manifest = JSON.parse(
        await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
      );
      expect(manifest.runtime?.guestCopies).toEqual([expect.objectContaining({ destination })]);
      expect(manifest.runtime.guestCopies[0]).not.toHaveProperty("receipt");
      expect(published.get(destination)).toBe(receipt);
      const folder = path.join(f.target, "skills", destination);
      const saved = path.join(f.target, "original");
      if (when === "before") {
        await fs.rename(folder, saved);
        await fs.cp(saved, folder, { recursive: true });
      }
      expect(await f.sync()).toHaveLength(1);
      expect(publish.mock.calls.at(-1)![0].destination).toBe(destination);
      expect(published.get(destination)).toBe(when === "before" ? fresh : receipt);
      f.config.skills!.entries = { demo: { enabled: false } };
      expect(await f.sync()).toEqual([]);
      const cleanup = () =>
        retireWorkspaceSkillGenerations({
          qualified: [],
          targetWorkspaceDir: f.target,
          managedRemote,
          assertCurrent: () => {},
          retire: async (run) => run(() => {}),
        });
      await cleanup();
      if (when === "before") {
        await fs.access(folder);
        await fs.rm(folder, { recursive: true });
        await fs.rename(saved, folder);
        await cleanup();
      }
      expect(retire).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ destination, receipt: when === "before" ? fresh : receipt }),
      );
      await expect(fs.access(folder)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("refuses unscoped publication and checkpoints the host before selection", async () => {
    const f = await createFixture();
    const publish = vi.fn<PublishSkill>().mockImplementation(async ({ checkpoint }) => {
      await checkpoint!();
      return "verified" as const;
    });
    const transport = {
      publicationScope: "  ",
      prepare: async () => {},
      runCommand: vi.fn(),
      publish,
      listPublished: vi.fn(async () => new Map<string, string>()),
      retire: vi.fn(),
    };
    f.selection.backend = { ...guest("guest-retry"), skillRuntimeTransport: transport };
    f.admission.mockResolvedValue({
      kind: "installed",
      container: "guest-retry",
      family: "node",
      executable: "/bin/node",
    });
    expect(await f.sync()).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    transport.publicationScope = "gateway";
    const filesystem = refresh.syncSkillsFilesystem;
    const spy = vi.spyOn(refresh, "syncSkillsFilesystem").mockImplementation(async (...args) => {
      const [request] = args;
      if (
        request.operation === "manifest" &&
        (request.manifest as { skillsVersion: number }).skillsVersion !== -1 &&
        publish.mock.calls.length
      ) {
        throw new Error("interrupted final selection");
      }
      return filesystem(...args);
    });
    await expect(f.sync()).rejects.toThrow("interrupted final selection");
    spy.mockRestore();
    expect(publish).toHaveBeenCalledOnce();
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.skillsVersion).toBe(-1);
    expect(manifest.runtime.guestCopies).toEqual([
      expect.objectContaining({ destination: publish.mock.calls[0]![0].destination }),
    ]);
  });

  it.each([true, false])(
    "defers guest cleanup until the last reader exits (created here: %s)",
    async (owned) => {
      const f = await createFixture();
      const scopeKey = "guest-upgrade";
      const runtimeId = "remote-helper";
      const receipt = "c".repeat(64) + "-" + "d".repeat(64);
      const published = new Map<string, string>();
      const publish = vi.fn<PublishSkill>().mockResolvedValue("verified");
      if (owned) {
        publish.mockImplementationOnce(async ({ destination, checkpoint }) => {
          await checkpoint!();
          published.set(destination, receipt);
          return "verified" as const;
        });
      }
      const retireGuest = vi
        .fn<NonNullable<NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>["retire"]>>()
        .mockRejectedValueOnce(new Error("guest disconnected"))
        .mockImplementation(async ({ destination }) => {
          published.delete(destination);
        });
      const backend = {
        ...guest(runtimeId),
        id: "managed",
        configLabel: "fixture",
        skillRuntimeTransport: {
          publicationScope: "gateway",
          prepare: vi.fn(async () => {}),
          runCommand: vi.fn(),
          publish,
          listPublished: async () => new Map(published),
          retire: retireGuest,
        },
      };
      f.selection.backend = backend;
      f.admission.mockResolvedValue({
        kind: "installed",
        container: runtimeId,
        family: "node",
        executable: "/bin/node",
      });
      await updateRegistry({
        containerName: runtimeId,
        backendId: backend.id,
        sessionKey: scopeKey,
        workspaceDir: f.target,
        image: backend.configLabel,
        createdAtMs: 1,
        lastUsedAtMs: 1,
      });
      vi.spyOn(persistent, "hasSandboxPersistentExecCustody").mockResolvedValue(false);
      using use = await acquireSandboxRuntimeUse({ workspaceDir: f.target, scopeKey });
      using lifetime = new DisposableStack();
      const setupUse = lifetime.adopt(retainSandboxContainerUsage(scopeKey), (release) =>
        release(),
      );
      const retire = async () => {
        const qualified = await f.qualify();
        expect(qualified).toHaveLength(1);
        await retireUnusedSandboxSkillGenerations({
          workspaceDir: f.target,
          targetWorkspaceDir: f.target,
          scopeKey,
          materialized: false,
          managedRemote: backend,
          qualified,
          setupUse,
          assertCurrent: () => {},
          retire: async (run) => {
            await use.retireUnused(run);
          },
        });
      };
      const [prior] = await f.sync();
      const original = publish.mock.calls[0]![0];
      expect(await f.sync()).toEqual([prior]);
      await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("new");\n');
      await f.publish();
      const [current] = await f.sync();
      expect(current!.readPath).not.toBe(prior!.readPath);
      const release = retainSandboxContainerUsage(scopeKey);
      try {
        await retire();
        expect(retireGuest).not.toHaveBeenCalled();
        await fs.access(prior!.readPath);
      } finally {
        release();
      }
      if (owned) {
        await retire();
        expect(retireGuest).toHaveBeenCalledOnce();
        await fs.access(prior!.readPath);
      }
      await retire();
      if (owned) {
        expect(retireGuest).toHaveBeenCalledTimes(2);
        expect(retireGuest.mock.calls[1]![0]).toMatchObject({
          destination: original.destination,
          receipt,
        });
        expect(retireGuest.mock.calls[1]![0]).not.toHaveProperty("files");
      } else {
        expect(retireGuest).not.toHaveBeenCalled();
      }
      await expect(fs.access(prior!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
      await fs.access(current!.readPath);
      expect(await f.qualify()).toEqual([]);
    },
  );

  it.for([
    "upgrade",
    "removed",
    "unseen",
    "independent",
    "shared-rw",
    "joining",
    "leaving",
    "replaced",
  ] as const)(
    "retires a released helper only for its registered consumers (%s)",
    async (mode, { signal }) => {
      const f = await createFixture();
      const { helper, revision, readPath } = await seedReleased(f);
      const a = guest("a-shared");
      const b = guest("b-shared");
      const materialized = mode === "independent" || mode === "shared-rw";
      const workspaceDir = materialized ? f.workspace : f.target;
      const scopeKey = "shared";
      const register = (backend: SandboxBackendHandle, createdAtMs = 1) =>
        updateRegistry({
          containerName: backend.runtimeId,
          backendId: backend.id,
          sessionKey: backend === b && mode === "independent" ? "other" : scopeKey,
          workspaceDir:
            backend === b && mode === "shared-rw" ? path.join(f.workspace, "other") : workspaceDir,
          image: "fixture",
          createdAtMs,
          lastUsedAtMs: createdAtMs,
        });
      await register(a);
      if (mode !== "joining") {
        await register(b);
      }
      const custody = vi
        .spyOn(persistent, "hasSandboxPersistentExecCustody")
        .mockResolvedValue(false);
      using use = await acquireSandboxRuntimeUse({ workspaceDir, scopeKey });
      using lifetime = new DisposableStack();
      const setupUse = lifetime.adopt(retainSandboxContainerUsage(scopeKey), (release) =>
        release(),
      );
      if (mode === "independent") {
        lifetime.adopt(retainSandboxContainerUsage("other"), (release) => release());
      }
      let first = true;
      const select = (backend: SandboxBackendHandle) => {
        f.selection.contextKey = (backend === a ? "a" : "b").repeat(64);
        f.selection.backend = backend;
      };
      const retire = async () => {
        const qualified = await f.qualify();
        expect(qualified).toMatchObject([
          { contextKey: f.selection.contextKey, sourceRevision: f.revision },
        ]);
        const retired = vi.fn();
        await retireUnusedSandboxSkillGenerations({
          workspaceDir,
          targetWorkspaceDir: f.target,
          scopeKey,
          materialized,
          qualified,
          setupUse,
          assertCurrent: () => {},
          retire: async (run) => {
            if (first) {
              first = false;
              if (mode === "joining") {
                await register(b);
              } else if (mode === "leaving" || mode === "replaced") {
                await removeRegistryEntry(b.runtimeId);
                if (mode === "replaced") {
                  await register(b, 2);
                }
              }
            }
            await use.retireUnused(async (current) => {
              await run(current);
              retired();
            });
          },
        });
        expect(retired).toHaveBeenCalledOnce();
      };
      const installed = { kind: "installed", family: "node", executable: "/bin/node" } as const;
      select(a);
      f.admission.mockResolvedValue({ ...installed, container: a.runtimeId });
      const [active] = await f.sync();
      expect(active?.sourceRevision).toBe(f.revision);
      if (mode === "independent") {
        const busy = await readRegistryEntry(b.runtimeId);
        expect(busy).not.toBeNull();
        await withSandboxRegistryEntryLock(busy!, () => withinTest(retire(), signal));
        expect(custody.mock.calls).toEqual([[{ containerName: a.runtimeId }]]);
      } else {
        await retire();
        await fs.access(helper);
        if (mode === "leaving" || mode === "replaced" || mode === "joining") {
          expect(custody).not.toHaveBeenCalled();
          if (mode === "leaving") {
            await register(b);
          }
        }
        select(b);
        f.selection.backend = undefined;
        f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
        const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
        const runtime = async () => JSON.parse(await fs.readFile(manifestPath, "utf8")).runtime;
        const committed = await runtime();
        const document = path.join(f.skill, "SKILL.md");
        const contents = await fs.readFile(document);
        if (mode === "unseen") {
          await removePackagedSource(f, "cold");
        }
        f.bound.mockClear();
        expect(await f.sync([])).toEqual([]);
        expect(f.bound).not.toHaveBeenCalledWith("qualify");
        expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
        expect(f.bound).toHaveBeenCalledWith("qualify");
        expect(await runtime()).toEqual(committed);
        if (mode === "unseen") {
          await fs.writeFile(document, contents);
          await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
        } else {
          select(b);
          const probe = vi
            .fn<SandboxBackendHandle["runShellCommand"]>()
            .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
          runtimeAdmission.bindSandboxSkillRuntimeOwner(b, { runRuntimeProbe: probe });
          f.admission.mockResolvedValue({ kind: "pending", reason: "No JavaScript runtime" });
          expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
          expect(probe).toHaveBeenCalledOnce();
          f.selection.backend = undefined;
          expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
          select(b);
          probe.mockResolvedValue({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
          expect(await f.sync()).toEqual([]);
          expect(probe).toHaveBeenCalledTimes(2);
          f.selection.backend = undefined;
          expect(await f.sync()).toEqual([]);
          expect(probe).toHaveBeenCalledTimes(2);
        }
        if (mode === "upgrade") {
          select(b);
          f.admission.mockResolvedValue({ ...installed, container: b.runtimeId });
          expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
          await fs.access(helper);
        } else {
          await removeRegistryEntry(b.runtimeId);
          select(a);
          f.admission.mockResolvedValue({ ...installed, container: a.runtimeId });
        }
        await retire();
      }
      await expect(fs.access(helper)).rejects.toMatchObject({ code: "ENOENT" });
      await fs.access(active!.readPath);
      expect(await f.qualify()).toEqual([]);
    },
  );
});

it.each(["upgrade", "revoke", "both-first"] as const)(
  "keeps one released copy until the last context qualifies its replacement or loses access (%s)",
  async (mode) => {
    const f = await createFixture();
    const { readPath, helper, revision } = await seedReleased(f);
    const probe = vi
      .fn<SandboxBackendHandle["runShellCommand"]>()
      .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
    const backend = guest();
    runtimeAdmission.bindSandboxSkillRuntimeOwner(backend, { runRuntimeProbe: probe });
    const installed = {
      kind: "installed",
      container: "guest",
      family: "node",
      executable: "/bin/node",
    } as const;
    const stopped = { kind: "pending", reason: "Cannot start Node." } as const;
    const a = "a".repeat(64),
      b = "b".repeat(64);
    f.selection.backend = backend;
    for (const contextKey of [a, b]) {
      f.selection.contextKey = contextKey;
      expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
    }
    const retire = async (contextKey: string) => {
      f.selection.contextKey = contextKey;
      const qualified = await f.qualify();
      expect(qualified).toMatchObject([{ contextKey, sourceRevision: f.revision }]);
      await retireWorkspaceSkillGenerations({
        targetWorkspaceDir: f.target,
        qualified,
        assertCurrent: () => {},
        retire: async (run) => run(() => {}),
      });
    };
    f.selection.contextKey = a;
    f.admission.mockResolvedValue(installed);
    const [active] = await f.sync();
    expect(active?.sourceRevision).toBe(f.revision);
    if (mode === "both-first") {
      f.selection.contextKey = b;
      expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
    }
    await retire(a);
    await fs.access(helper);
    f.selection.contextKey = b;
    if (mode !== "both-first") {
      f.admission.mockResolvedValue(stopped);
      f.selection.backend = undefined;
      f.bound.mockClear();
      expect(await f.sync([])).toEqual([]);
      expect(f.bound).toHaveBeenCalledExactlyOnceWith("bind");
      expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
      expect(probe).toHaveBeenCalledTimes(3);
      f.selection.backend = backend;
      probe.mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      expect(await f.sync()).toEqual([]);
      await fs.access(helper);
      expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
      if (mode === "revoke") {
        f.config.skills!.allowBundled = [];
        expect(await f.sync()).toEqual([]);
        await expect(fs.access(active!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.access(helper)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      f.admission.mockResolvedValue(installed);
      expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
      await fs.access(helper);
    }
    await retire(b);
    await expect(fs.access(helper)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.access(active!.readPath);
    expect(await f.qualify()).toEqual([]);
  },
);

it("qualifies a verified predecessor independently of the incoming JavaScript bundle", async () => {
  const f = await createFixture();
  const { readPath, helper, revision, manifest, manifestPath } = await seedReleased(f);
  const incoming = path.join(f.skill, "helper.mjs");
  const content = await fs.readFile(incoming);
  await fs.unlink(incoming);
  const probe = vi
    .fn<SandboxBackendHandle["runShellCommand"]>()
    .mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
  f.selection.backend = guest();
  runtimeAdmission.bindSandboxSkillRuntimeOwner(f.selection.backend, { runRuntimeProbe: probe });
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith(expect.stringContaining("Packaged"), "demo");
  f.pending.mockClear();
  expect(await f.sync()).toMatchObject([{ readPath, sourceRevision: revision }]);
  expect(f.pending).not.toHaveBeenCalled();
  const record = manifest.skills["skills/demo"];
  for (const invalid of [
    { ...record, name: "other" },
    { ...record, revision: "invalid" },
  ]) {
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, skills: { "skills/demo": invalid } }),
    );
    expect(await f.sync()).toEqual([]);
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const released = await fs.readFile(helper);
  await fs.writeFile(helper, "changed");
  expect(await f.sync()).toEqual([]);
  expect(f.admission).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(2);
  await fs.writeFile(helper, released);
  await fs.writeFile(incoming, content);
  f.admission.mockResolvedValue({
    kind: "installed",
    container: "guest",
    family: "node",
    executable: "/bin/node",
  });
  expect(await f.sync()).toMatchObject([{ sourceRevision: f.revision }]);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("selects only a matching released helper until the guest can run its replacement", async () => {
  const f = await createFixture();
  const { readPath, helper, revision } = await seedReleased(f);

  const [original] = await f.sync();
  expect(original).toMatchObject({
    skillName: "demo",
    readPath,
    sourceArtifact: "skills/demo",
    sourceRevision: revision,
  });
  expect(f.pending).not.toHaveBeenCalled();
  expect(await f.sync([])).toEqual([]);
  expect(await f.sync()).toEqual([original]);
  const released = await fs.readFile(helper);
  await fs.writeFile(helper, "changed");
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith("Guest is stopped.", "demo");
  await fs.writeFile(helper, released);
  f.pending.mockClear();
  f.selection.backend = guest();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [updated] = await f.sync();
  expect(updated?.sourceRevision).toBe(f.revision);
  expect(await fs.readFile(updated!.readPath, "utf8")).toContain("'/usr/bin/node'");
  f.admission.mockResolvedValue({ kind: "pending", reason: "Runtime unavailable." });
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith("Runtime unavailable.", "demo");
  const probe = vi
    .fn<SandboxBackendHandle["runShellCommand"]>()
    .mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    .mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
  runtimeAdmission.bindSandboxSkillRuntimeOwner(f.selection.backend, { runRuntimeProbe: probe });
  f.pending.mockClear();
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith("Runtime unavailable.", "demo");
  expect(await fs.readFile(helper)).toEqual(released);
  await fs.access(updated!.readPath);
  f.pending.mockClear();
  expect(await f.sync()).toEqual([original]);
  expect(f.pending).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(2);
  await fs.access(updated!.readPath);
  f.config.skills!.allowBundled = [];
  expect(await f.sync()).toEqual([]);
  await expect(fs.access(helper)).rejects.toMatchObject({ code: "ENOENT" });
});

it("projects the last live choice for reports without launching the guest or retiring a newer fallback", async () => {
  const f = await createFixture();
  const { readPath, revision, helper } = await seedReleased(f);
  const backend = guest();
  const probe = vi
    .fn<SandboxBackendHandle["runShellCommand"]>()
    .mockResolvedValue({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  runtimeAdmission.bindSandboxSkillRuntimeOwner(backend, { runRuntimeProbe: probe });
  const stopped = { kind: "pending", reason: "Guest unavailable." } as const;
  const installed = {
    kind: "installed",
    container: "guest",
    family: "node",
    executable: "/bin/node",
  } as const;
  const report = async () => {
    f.selection.backend = undefined;
    f.admission.mockResolvedValue(stopped);
    f.pending.mockClear();
    const count = probe.mock.calls.length;
    const paths = await f.sync();
    expect(probe).toHaveBeenCalledTimes(count);
    expect(f.pending).toHaveBeenCalledTimes(paths.length ? 0 : 1);
    return paths;
  };
  f.selection.backend = backend;
  expect(await f.sync()).toEqual([]);
  expect(await report()).toEqual([]);
  expect(await report()).toEqual([]);
  f.selection.backend = backend;
  f.admission.mockResolvedValue(installed);
  const [active] = await f.sync();
  expect(active?.sourceRevision).toBe(f.revision);
  const stale = await f.qualify();
  expect(stale).toHaveLength(1);
  expect(await report()).toEqual([active]);
  f.selection.backend = backend;
  expect(await f.sync()).toEqual([]);
  expect(await report()).toEqual([]);
  f.selection.backend = backend;
  probe.mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
  const fallback = await f.sync();
  expect(fallback).toMatchObject([{ readPath, sourceRevision: revision }]);
  await retireWorkspaceSkillGenerations({
    targetWorkspaceDir: f.target,
    qualified: stale,
    assertCurrent: () => {},
    retire: async (run) => run(() => {}),
  });
  await fs.access(helper);
  expect(await report()).toEqual(fallback);
  f.selection.contextKey = "b".repeat(64);
  f.selection.backend = backend;
  probe.mockResolvedValue({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  expect(await f.sync()).toEqual([]);
  expect(await report()).toEqual([]);
  f.selection.contextKey = "a".repeat(64);
  expect(await report()).toEqual(fallback);
  f.selection.backend = backend;
  f.admission.mockResolvedValue(installed);
  expect(await f.sync()).toEqual([active]);
  expect(await report()).toEqual([active]);
});

it("keeps an unbound legacy helper untouched and publishes only after guest admission", async () => {
  const f = await createFixture();
  const legacy = await seedLegacy(f);
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith("Guest is stopped.", "demo");
  expect(await fs.readFile(path.join(legacy, "helper.py"), "utf8")).toContain("working legacy");
  f.admission.mockResolvedValue({
    kind: "bundled",
    image: "image",
    container: "container",
    arch: "arm64",
    version: "24.24.0",
    executable: "/workspace/skills/.openclaw-runtime/qualified/bin/node",
  });
  const [usage] = await f.sync();
  expect(usage).toMatchObject({
    skillName: "demo",
    sourceRevision: f.revision,
    sourceArtifact: "skills/demo",
  });
  expect(await fs.readFile(usage!.readPath, "utf8")).toContain(
    "/workspace/skills/.openclaw-runtime/qualified/bin/node",
  );
  expect(
    await fs.readFile(path.join(path.dirname(usage!.readPath), "helper.mjs"), "utf8"),
  ).toContain('"original"');
  expect(await fs.readFile(path.join(legacy, "helper.py"), "utf8")).toContain("working legacy");
  await retireWorkspaceSkillGenerations({
    targetWorkspaceDir: f.target,
    qualified: [],
    assertCurrent: () => {},
    retire: async (run) => run(() => {}),
  });
  expect(await fs.readFile(path.join(legacy, "helper.py"), "utf8")).toContain("working legacy");
  await fs.access(usage!.readPath);
});

it.each(["node", "bun"] as const)(
  "projects the winning %s invocation over host instructions",
  async (family) => {
    const f = await createFixture();
    const document = path.join(f.skill, "SKILL.md");
    await fs.writeFile(
      document,
      (await fs.readFile(document, "utf8")).replace("Run node", "Run bun --no-install"),
    );
    const sourceRevision = await f.publish();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family,
      executable: `/opt/custom runtime/bin/${family}`,
    });
    const [usage] = await f.sync();
    expect(await fs.readFile(usage!.readPath, "utf8")).toContain(
      `run JavaScript helpers with \`/bin/sh -c 'unset NODE_OPTIONS NODE_PATH && exec "$@"' openclaw-skill '/opt/custom runtime/bin/${family}'${family === "bun" ? " --config=/dev/null --no-env-file --no-install" : ""}\``,
    );
    expect(usage!.sourceRevision).toBe(sourceRevision);
  },
);

it("defers an older Bun projection until it can publish the corrected invocation", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "bun",
    executable: "/usr/bin/bun",
  });
  const [published] = await f.sync();
  const directory = path.dirname(published!.readPath);
  const oldInstructions = (await fs.readFile(published!.readPath, "utf8")).replace(
    "'/usr/bin/bun' --config=/dev/null --no-env-file --no-install",
    "'/usr/bin/bun' --no-install",
  );
  const mode = (await fs.stat(published!.readPath)).mode & 0o777;
  await fs.rm(published!.readPath);
  await fs.writeFile(published!.readPath, oldInstructions, { flag: "wx", mode });
  const oldRevision = prepareSkillBundle(await readSkillBundleTree(directory)).revision;
  const skills = path.dirname(directory);
  const manifestPath = path.join(skills, ".openclaw-sync.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const generation = manifest.runtime.generations[0];
  generation.destination = generation.destination.replace(generation.revision, oldRevision);
  generation.revision = oldRevision;
  manifest.destinations[generation.identity] = generation.destination;
  const oldDirectory = path.join(skills, generation.destination);
  await fs.rename(directory, oldDirectory);
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalled();
  f.selection.backend = guest();
  f.admission.mockClear();
  expect(await f.sync()).toEqual([]);
  expect(f.admission).not.toHaveBeenCalled();
  await f.publish();
  const [corrected] = await f.sync();
  expect(await fs.readFile(corrected!.readPath, "utf8")).toContain(
    " --config=/dev/null --no-env-file --no-install",
  );
  expect(await fs.readFile(path.join(oldDirectory, "SKILL.md"), "utf8")).toBe(oldInstructions);
});

it.each(["missing", "changed"] as const)(
  "does not admit a runtime for an unverified %s source",
  async (kind) => {
    const f = await createFixture();
    if (kind === "missing") {
      await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
    } else {
      await fs.writeFile(path.join(f.skill, "helper.mjs"), "unpublished source");
    }
    expect(await f.sync()).toEqual([]);
    expect(f.admission).not.toHaveBeenCalled();
    expect(f.pending).toHaveBeenCalled();
  },
);

it.each(["node", "bun", "bundled"] as const)(
  "qualifies the retained %s invocation when publication is unavailable",
  async (kind) => {
    const f = await createFixture();
    const family = kind === "bun" ? "bun" : "node";
    const executable =
      kind === "bundled"
        ? "/workspace/skills/.openclaw-runtime/qualified/bin/node"
        : `/opt/prior runtime/bin/${family}`;
    const admitted: runtimeAdmission.SandboxSkillRuntimeAdmission =
      kind === "bundled"
        ? {
            kind: "bundled" as const,
            image: "image",
            container: "container",
            arch: "arm64" as const,
            version: "24.24.0",
            executable,
          }
        : {
            kind: "installed" as const,
            image: "image",
            container: "container",
            family,
            executable,
          };
    f.admission.mockResolvedValue(admitted);
    const [original] = await f.sync();
    f.selection.backend = guest("new-container");
    await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
    f.admission
      .mockClear()
      .mockResolvedValue({ kind: "pending", reason: "Prior invocation unavailable." });
    expect(await f.sync()).toEqual([]);
    expect(f.admission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requiredRuntime: { kind: admitted.kind, family, executable },
        stage: undefined,
      }),
    );
    expect(await fs.readFile(original!.readPath, "utf8")).toContain(executable);
    f.admission.mockClear().mockResolvedValue(admitted);
    expect(await f.sync()).toEqual([original]);
    expect(f.admission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requiredRuntime: { kind: admitted.kind, family, executable },
        stage: undefined,
      }),
    );
  },
);

it("retains the committed generation across interrupted publication and prunes it on revocation", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [original] = await f.sync();
  await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("updated");\n');
  const updatedRevision = await f.publish();
  expect(updatedRevision).not.toBe(f.revision);
  const dispatch = refresh.syncSkillsFilesystem;
  const stop = new Error("Interrupted before new skill publication.");
  const interruption = vi
    .spyOn(refresh, "syncSkillsFilesystem")
    .mockImplementation((request, ...args) => {
      if (request.operation === "generation") {
        return Promise.reject(stop);
      }
      return dispatch(request, ...args);
    });
  await expect(f.sync()).rejects.toBe(stop);
  interruption.mockRestore();
  f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
  const [retained] = await f.sync();
  expect(retained).toEqual(original);
  expect(retained!.sourceRevision).toBe(f.revision);
  expect(
    await fs.readFile(path.join(path.dirname(retained!.readPath), "helper.mjs"), "utf8"),
  ).toContain('"original"');
  expect(f.pending).not.toHaveBeenCalled();
  expect(await f.sync([])).toEqual([]);
  expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
  expect(await f.sync()).toEqual([original]);
  f.config.skills!.allowBundled = [];
  expect(await f.sync()).toEqual([]);
  await expect(fs.access(original!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("accepts packaged hardlinks but never grants runtime authority to a copied override", async () => {
  const f = await createFixture();
  const helper = path.join(f.skill, "helper.mjs");
  const storeFile = path.join(f.packageRoot, "store-file");
  await fs.rename(helper, storeFile);
  await fs.link(storeFile, helper);
  await f.publish();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  expect(await f.sync()).toHaveLength(1);
  const override = path.join(f.workspace, "skills", "demo");
  await fs.mkdir(path.dirname(override), { recursive: true });
  await fs.cp(f.skill, override, { recursive: true });
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  f.admission.mockClear();
  const [usage] = await f.sync();
  expect(usage!.sourceRevision).toBeUndefined();
  expect(usage!.skillFile).toBe(path.join(override, "SKILL.md"));
  expect(f.admission).not.toHaveBeenCalled();
});

it("keeps the last committed selection of each stopped context through idle retirement", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [contextA] = await f.sync();
  await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("context B");\n');
  await f.publish();
  f.selection.contextKey = "b".repeat(64);
  const [contextB] = await f.sync();
  await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("context B update");\n');
  await f.publish();
  const [latestB] = await f.sync();
  f.admission
    .mockResolvedValueOnce({ kind: "pending", reason: "Permission denied" })
    .mockResolvedValueOnce({ kind: "pending", reason: "Permission denied" });
  expect(await f.qualify()).toEqual([]);
  expect(f.admission).toHaveBeenLastCalledWith(expect.objectContaining({ requireFresh: true }));
  await fs.access(contextB!.readPath);
  const qualified = await f.qualify();
  expect(qualified.map((row) => row.contextKey)).toEqual([f.selection.contextKey]);
  const retire = (controller?: AbortController) =>
    retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified,
      signal: controller?.signal,
      assertCurrent: () => {},
      retire: async (run) => {
        controller?.abort(new Error("cancel active retirement"));
        await run(() => {});
      },
    });
  await expect(retire(new AbortController())).rejects.toThrow("cancel active retirement");
  await fs.access(contextB!.readPath);
  const helper = path.join(path.dirname(latestB!.readPath), "helper.mjs");
  const content = await fs.readFile(helper);
  await fs.rm(helper);
  await retire();
  expect(await fs.readFile(contextB!.readPath, "utf8")).toContain("Packaged helper");
  await fs.writeFile(helper, content);
  await retire();
  await expect(fs.access(contextB!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(latestB!.readPath, "utf8")).toContain("Packaged helper");
  f.selection.contextKey = "a".repeat(64);
  f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
  expect(await f.sync()).toEqual([contextA]);
  expect(
    await fs.readFile(path.join(path.dirname(contextA!.readPath), "helper.mjs"), "utf8"),
  ).toContain('"original"');
});

it.each(["remove", "manifest"] as const)(
  "preserves committed bindings when interrupted during %s",
  async (operation) => {
    const f = await createFixture();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const [original] = await f.sync();
    await fs.mkdir(path.join(f.target, "skills", "stale"));
    await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("updated");\n');
    await f.publish();
    const dispatch = refresh.syncSkillsFilesystem;
    const stop = new Error("Publication interrupted");
    const interruption = vi
      .spyOn(refresh, "syncSkillsFilesystem")
      .mockImplementation((request, ...args) => {
        if (request.operation === operation) {
          return Promise.reject(stop);
        }
        return dispatch(request, ...args);
      });
    await expect(f.sync()).rejects.toBe(stop);
    interruption.mockRestore();
    f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
    expect(await f.sync()).toEqual([original]);
  },
);

it("does not bind a fresh copied declaration to packaged selection", async () => {
  const f = await createFixture();
  const override = path.join(f.workspace, "skills", "demo");
  await fs.mkdir(path.dirname(override), { recursive: true });
  await fs.cp(f.skill, override, { recursive: true });
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  const [usage] = await f.sync();
  expect(usage!.sourceRevision).toBeUndefined();
  expect(usage!.skillFile).toBe(path.join(override, "SKILL.md"));
  expect(f.bound).not.toHaveBeenCalled();
  expect(f.admission).not.toHaveBeenCalled();
});

it.each(["document", "directory"] as const)(
  "retains an authorized vanished %s while syncing siblings and removing deselected bytes",
  async (missing) => {
    const f = await createFixture();
    for (const name of ["sibling", "removed"]) {
      const directory = path.join(f.packageRoot, "skills", name);
      await fs.mkdir(directory);
      await fs.writeFile(
        path.join(directory, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} helper\nmetadata: {"openclaw":{"sandboxRuntime":"node"}}\n---\nRun node helper.mjs.\n`,
      );
      await fs.writeFile(path.join(directory, "helper.mjs"), 'console.log("sibling");');
    }
    await f.publish();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const original = await f.sync();
    const demo = original.find((usage) => usage.skillName === "demo")!;
    const removed = original.find((usage) => usage.skillName === "removed")!;
    await removePackagedSource(f, missing);
    f.config.skills!.allowBundled = ["demo", "sibling"];
    const result = await f.sync(["demo", "sibling"]);
    expect(result.map((usage) => usage.skillName).toSorted()).toEqual(["demo", "sibling"]);
    expect(result.find((usage) => usage.skillName === "demo")).toEqual(demo);
    expect(await fs.readFile(demo.readPath, "utf8")).toContain("Packaged helper");
    await expect(fs.access(removed.readPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.pending).not.toHaveBeenCalled();
  },
);

it("keeps a committed delivery bound when its package lookup fails", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  await f.sync();
  f.bound.mockClear();
  const failure = new Error("Package disappeared");
  vi.mocked(packageRoots.resolveOpenClawPackageRoot).mockRejectedValueOnce(failure);
  await expect(f.sync()).rejects.toBe(failure);
  expect(f.bound).toHaveBeenCalledExactlyOnceWith("bind");
});

it.each(["document", "directory"] as const)(
  "does not attribute an unresolved present %s to the packaged manifest",
  async (kind) => {
    const f = await createFixture();
    const entries = await prepareWorkspaceSkills(f.workspace, {
      bundledSkillsDir: path.join(f.packageRoot, "skills"),
      managedSkillsDir: path.join(f.workspace, ".managed"),
      config: { plugins: { enabled: false } },
    });
    const target = kind === "directory" ? f.skill : path.join(f.skill, "SKILL.md");
    await fs.rm(target, { recursive: kind === "directory" });
    await fs.symlink(path.join(f.packageRoot, "absent"), target);
    expect(await prepareBundledSandboxSkillSources(entries)).toEqual(new Map());
  },
);

it("does not attribute a vanished directory without its exact prepared manifest entry", async () => {
  const f = await createFixture();
  const entries = await prepareWorkspaceSkills(f.workspace, {
    bundledSkillsDir: path.join(f.packageRoot, "skills"),
    managedSkillsDir: path.join(f.workspace, ".managed"),
    config: { plugins: { enabled: false } },
  });
  await fs.rm(f.skill, { recursive: true });
  await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
  expect(await prepareBundledSandboxSkillSources(entries)).toEqual(new Map());
});

it.each(["document", "directory"] as const)(
  "requalifies a missing packaged %s after cold discovery without changing attribution",
  async (missing) => {
    const f = await createFixture();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const [original] = await f.sync();
    await fs.rm(missing === "document" ? path.join(f.skill, "SKILL.md") : f.skill, {
      recursive: missing === "directory",
    });
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockClear();
    expect(await f.sync()).toEqual([original]);
    expect(f.admission).not.toHaveBeenCalled();
    expect(original!.sourceRevision).toBe(f.revision);
    expect(original!.sourceArtifact).toBe("skills/demo");
    f.config.skills!.allowBundled = [];
    expect(await f.sync()).toEqual([]);
    await expect(fs.access(original!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("never selects missing-source bytes over an unselected higher-priority claimant", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [original] = await f.sync();
  await fs.rm(path.join(f.skill, "SKILL.md"));
  const override = path.join(f.workspace, "skills", "demo");
  await fs.mkdir(override, { recursive: true });
  await fs.writeFile(
    path.join(override, "SKILL.md"),
    '---\nname: demo\ndescription: Override\nmetadata: {"openclaw":{"requires":{"bins":["missing-selection-test-binary"]}}}\n---\nOverride\n',
  );
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  expect(await f.sync(["demo"])).toEqual([]);
  expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
});

it("requires the current manifest slot and original key for missing-source admission", async () => {
  const f = await createFixture();
  const document = path.join(f.skill, "SKILL.md");
  await fs.writeFile(
    document,
    (await fs.readFile(document, "utf8")).replace(
      '"sandboxRuntime":"node"',
      '"sandboxRuntime":"node","skillKey":"qualified-demo"',
    ),
  );
  await f.publish();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [original] = await f.sync();
  await fs.rm(document);
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  f.config.skills!.allowBundled = ["qualified-demo"];
  expect(await f.sync()).toEqual([original]);
  const manifestPath = path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  delete manifest.skills["skills/demo"];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  expect(await f.sync()).toEqual([]);
  expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
  f.config.skills!.entries = { "qualified-demo": { enabled: false } };
  expect(await f.sync()).toEqual([]);
  await expect(fs.access(original!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps a ready sibling selected when another packaged helper is pending", async () => {
  const f = await createFixture();
  const sibling = path.join(f.packageRoot, "skills", "sibling");
  await fs.mkdir(sibling);
  await fs.writeFile(
    path.join(sibling, "SKILL.md"),
    '---\nname: sibling\ndescription: Ready helper\nmetadata: {"openclaw":{"sandboxRuntime":"node"}}\n---\nRun node helper.mjs.\n',
  );
  await fs.writeFile(path.join(sibling, "helper.mjs"), 'console.log("ready");');
  await f.publish();
  await fs.writeFile(path.join(f.skill, "helper.mjs"), "unpublished replacement");
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  expect((await f.sync()).map((entry) => entry.skillName)).toEqual(["sibling"]);
  expect(f.pending).toHaveBeenCalledWith(
    expect.stringContaining("Repair this OpenClaw installation"),
    "demo",
  );
});

it("does not substitute the prior origin for a same-name pending renamed slot", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const [original] = await f.sync();
  const moved = path.join(f.packageRoot, "skills", "renamed");
  await fs.rename(f.skill, moved);
  await fs.writeFile(
    path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST),
    JSON.stringify(await collectBundledSandboxSkills(f.packageRoot)),
  );
  await fs.writeFile(path.join(moved, "helper.mjs"), "unpublished replacement");
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalled();
  expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
});

async function removePackagedSource(
  f: Awaited<ReturnType<typeof createFixture>>,
  timing: "cold" | "document" | "directory",
) {
  const remove = () =>
    fs.rm(timing === "directory" ? f.skill : path.join(f.skill, "SKILL.md"), {
      recursive: timing === "directory",
    });
  if (timing === "cold") {
    await remove();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    return;
  }
  vi.mocked(packageRoots.resolveOpenClawPackageRoot).mockImplementationOnce(async () => {
    await remove();
    return f.packageRoot;
  });
}

it.each(["cold", "document", "directory"] as const)(
  "retains the exact generation matched by a restored manifest (%s)",
  async (timing) => {
    const f = await createFixture();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const manifestPath = path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST);
    const firstManifest = await fs.readFile(manifestPath);
    const [first] = await f.sync();
    await fs.writeFile(path.join(f.skill, "helper.mjs"), "updated generation");
    await f.publish();
    const [second] = await f.sync();
    expect(second!.readPath).not.toBe(first!.readPath);
    await fs.writeFile(manifestPath, firstManifest);
    await removePackagedSource(f, timing);
    expect(await f.sync()).toEqual([first]);
    expect(await fs.readFile(second!.readPath, "utf8")).toContain("Packaged helper");
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: await f.qualify(),
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    expect(await fs.readFile(first!.readPath, "utf8")).toContain("Packaged helper");
    await expect(fs.access(second!.readPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.sync()).toEqual([first]);
  },
);

it.each([false, true])(
  "commits ready runtime generations after an ordinary copy fails (commit failure=%s)",
  async (commitFails) => {
    const f = await createFixture();
    const ordinary = path.join(f.workspace, "skills", "ordinary");
    await fs.mkdir(ordinary, { recursive: true });
    await fs.writeFile(
      path.join(ordinary, "SKILL.md"),
      "---\nname: ordinary\ndescription: Ordinary helper\n---\n",
    );
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const dispatch = refresh.syncSkillsFilesystem;
    const commitFailure = new Error("Runtime custody commit failed");
    const failure = vi
      .spyOn(refresh, "syncSkillsFilesystem")
      .mockImplementation((request, ...args) => {
        if (request.operation === "copy" && request.source === ordinary) {
          return Promise.reject(new Error("Ordinary source unreadable"));
        }
        if (request.operation === "manifest" && commitFails) {
          const manifest = request.manifest as { runtime?: { generations: unknown[] } };
          if (manifest.runtime?.generations.length) {
            return Promise.reject(commitFailure);
          }
        }
        return dispatch(request, ...args);
      });
    if (commitFails) {
      await expect(f.sync()).rejects.toBe(commitFailure);
      return;
    }
    const [ready] = await f.sync();
    expect(ready?.skillName).toBe("demo");
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.runtime.generations).toHaveLength(1);
    expect(manifest.runtime.generations[0].destination).toBe(
      path.basename(path.dirname(ready!.readPath)),
    );
    expect(manifest.destinations['["ordinary","ordinary"]']).toBeUndefined();
    expect(manifest.skillsVersion).toBe(-1);
    expect(manifest.sourceVersion).toBe(-1);
    failure.mockRestore();
    await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
    expect(await f.sync([])).toEqual([]);
    expect(await fs.readFile(ready!.readPath, "utf8")).toContain("Packaged helper");
    expect((await f.sync()).find((entry) => entry.skillName === "demo")).toEqual(ready);
  },
);

it("does not restore a missing packaged slot when the selected bundled root changed", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  await f.sync();
  const manifest = JSON.parse(
    await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
  );
  await fs.rm(path.join(f.skill, "SKILL.md"));
  expect(
    await prepareBundledSandboxSkillSources([], {
      directory: path.join(f.target, "skills"),
      generations: manifest.runtime.generations,
      bundledRoot: f.workspace,
      custodianAllowed: false,
      claimedNames: [],
    }),
  ).toEqual(new Map());
});

it.each(["cold", "document", "directory"] as const)(
  "reports a current missing slot without admitting a different retained revision (%s)",
  async (timing) => {
    const f = await createFixture();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const [original] = await f.sync();
    await fs.writeFile(
      path.join(f.skill, "helper.mjs"),
      "new source without publication to this scope",
    );
    await f.publish();
    await removePackagedSource(f, timing);
    f.admission.mockClear();
    expect(await f.sync()).toEqual([]);
    expect(f.pending).toHaveBeenCalledWith(
      expect.stringContaining("Repair this OpenClaw installation"),
      "demo",
    );
    expect(f.admission).not.toHaveBeenCalled();
    expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
    f.pending.mockClear();
    expect(await f.sync([])).toEqual([]);
    expect(f.pending).not.toHaveBeenCalled();
  },
);

it("commits global revocation before a still-selected sibling lookup can fail", async () => {
  const f = await createFixture();
  const sibling = path.join(f.packageRoot, "skills", "sibling");
  await fs.mkdir(sibling);
  await fs.writeFile(
    path.join(sibling, "SKILL.md"),
    '---\nname: sibling\ndescription: Selected sibling\nmetadata: {"openclaw":{"sandboxRuntime":"node"}}\n---\nRun node helper.mjs.\n',
  );
  await fs.writeFile(path.join(sibling, "helper.mjs"), 'console.log("sibling");');
  await f.publish();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const original = await f.sync();
  const revoked = original.find((row) => row.skillName === "demo")!;
  const retained = original.find((row) => row.skillName === "sibling")!;
  f.config.skills!.allowBundled = ["sibling"];
  const failure = new Error("Selected sibling package lookup failed");
  vi.mocked(packageRoots.resolveOpenClawPackageRoot).mockRejectedValueOnce(failure);
  await expect(f.sync()).rejects.toBe(failure);
  await expect(fs.access(revoked.readPath)).rejects.toMatchObject({ code: "ENOENT" });
  await fs.access(retained.readPath);
  const manifest = JSON.parse(
    await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
  );
  expect(manifest.runtime.generations.map((row: { skillName: string }) => row.skillName)).toEqual([
    "sibling",
  ]);
  expect(Object.keys(manifest.destinations)).toEqual(['["sibling","sibling"]']);
});

it("does not read an unselected package merely because it declares a runtime", async () => {
  const f = await createFixture();
  vi.mocked(packageRoots.resolveOpenClawPackageRoot).mockClear();
  expect(await f.sync([])).toEqual([]);
  expect(packageRoots.resolveOpenClawPackageRoot).not.toHaveBeenCalled();
  expect(f.bound).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps ordinary copy retries outside runtime ownership (prior generation=%s)",
  async (priorGeneration) => {
    const f = await createFixture();
    if (priorGeneration) {
      f.admission.mockResolvedValue({
        kind: "installed",
        image: "image",
        container: "container",
        family: "node",
        executable: "/usr/bin/node",
      });
      await f.sync();
    }
    f.config.skills!.allowBundled = [];
    const ordinary = path.join(f.workspace, "skills", "ordinary");
    await fs.mkdir(ordinary, { recursive: true });
    await fs.writeFile(
      path.join(ordinary, "SKILL.md"),
      "---\nname: ordinary\ndescription: Ordinary helper\n---\n",
    );
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const dispatch = refresh.syncSkillsFilesystem;
    let attempts = 0;
    vi.spyOn(refresh, "syncSkillsFilesystem").mockImplementation((request, ...args) => {
      if (request.operation === "manifest") {
        const value = request.manifest as { runtime?: { generations: unknown[] } };
        expect(value.runtime?.generations).not.toEqual([]);
      }
      if (request.operation === "copy" && request.source === ordinary) {
        attempts += 1;
        return Promise.reject(new Error("Ordinary source unreadable"));
      }
      return dispatch(request, ...args);
    });
    expect(await f.sync()).toEqual([]);
    f.bound.mockClear();
    expect(await f.sync()).toEqual([]);
    expect(f.bound).not.toHaveBeenCalled();
    expect(attempts).toBe(2);
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.runtime).toBeUndefined();
    expect(manifest.skillsVersion).toBe(-1);
    expect(manifest.sourceVersion).toBe(-1);
  },
);

it.each([false, true])(
  "preserves an interrupted first runtime publication until replacement or revocation (revoke=%s)",
  async (revoke) => {
    const f = await createFixture();
    const declaration = await fs.readFile(path.join(f.skill, "SKILL.md"), "utf8");
    await fs.writeFile(
      path.join(f.skill, "SKILL.md"),
      "---\nname: demo\ndescription: Historical Python helper\n---\nRun python3 helper.py.\n",
    );
    await fs.writeFile(path.join(f.skill, "helper.py"), "print('legacy')\n");
    bumpSkillsSnapshotVersion({ workspaceDir: f.workspace });
    const [legacy] = await f.sync();
    expect(legacy?.sourceRevision).toBeUndefined();
    const legacyHelper = path.join(path.dirname(legacy!.readPath), "helper.py");
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    await fs.writeFile(path.join(f.skill, "SKILL.md"), declaration);
    await fs.rm(path.join(f.skill, "helper.py"));
    await f.publish();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const dispatch = refresh.syncSkillsFilesystem;
    const stop = new Error("First runtime publication interrupted.");
    const interruption = vi
      .spyOn(refresh, "syncSkillsFilesystem")
      .mockImplementation((request, ...args) =>
        request.operation === "generation" ? Promise.reject(stop) : dispatch(request, ...args),
      );
    await expect(f.sync()).rejects.toBe(stop);
    interruption.mockRestore();
    let retained = true;
    try {
      await fs.access(legacyHelper);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
      retained = false;
    }
    expect(retained).toBe(true);
    const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
    const checkpoint = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(checkpoint.runtime.generations).toEqual([]);
    expect(checkpoint.runtime.legacyRetirements).toHaveLength(1);
    f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
    expect(await f.sync()).toEqual([]);
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: [],
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    if (revoke) {
      f.config.skills!.allowBundled = [];
      expect(await f.sync()).toEqual([]);
      await expect(fs.access(legacyHelper)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await fs.readFile(manifestPath, "utf8")).runtime).toBeUndefined();
      return;
    }
    await fs.writeFile(path.join(f.skill, "helper.mjs"), 'console.log("replacement retry");\n');
    const retriedRevision = await f.publish();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const [current] = await f.sync();
    expect(current?.sourceRevision).toBe(retriedRevision);
    expect(current!.readPath).not.toBe(legacy!.readPath);
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: await f.qualify(),
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    await expect(fs.access(legacyHelper)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(current!.readPath, "utf8")).toContain("Packaged helper");
    expect(
      JSON.parse(await fs.readFile(manifestPath, "utf8")).runtime.legacyRetirements,
    ).toBeUndefined();
  },
);

it.each([
  { revoke: false, collision: false },
  { revoke: true, collision: false },
  { revoke: false, collision: true },
])(
  "preserves an omitted legacy helper through a narrower upgrade ($revoke, collision=$collision)",
  async ({ revoke, collision }) => {
    const f = await createFixture();
    const document = path.join(f.skill, "SKILL.md");
    const declaration = await fs.readFile(document, "utf8");
    await fs.writeFile(
      document,
      "---\nname: demo\ndescription: Historical helper\n---\nRun python3 helper.py.\n",
    );
    await fs.writeFile(path.join(f.skill, "helper.py"), "print('legacy')\n");
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const [legacy] = await f.sync();
    const legacyHelper = path.join(path.dirname(legacy!.readPath), "helper.py");
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");

    await fs.writeFile(document, declaration);
    await fs.rm(path.join(f.skill, "helper.py"));
    const sibling = path.join(f.packageRoot, "skills", "sibling");
    await fs.cp(f.skill, sibling, { recursive: true });
    await fs.writeFile(
      path.join(sibling, "SKILL.md"),
      declaration.replace("name: demo", "name: sibling"),
    );
    if (collision) {
      const ordinary = path.join(f.workspace, "skills", "demo");
      await fs.mkdir(ordinary, { recursive: true });
      await fs.writeFile(
        path.join(ordinary, "SKILL.md"),
        "---\nname: workspace-inspector\ndescription: Ordinary workspace helper\n---\n",
      );
    }
    await f.publish();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const narrow = collision ? ["sibling", "workspace-inspector"] : ["sibling"];
    const narrowed = await f.sync(narrow);
    expect(narrowed.map((row) => row.skillName).toSorted()).toEqual(narrow);
    if (collision) {
      expect(narrowed.find((row) => row.skillName === "workspace-inspector")!.readPath).not.toBe(
        legacy!.readPath,
      );
    }
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: [],
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");

    expect((await f.sync(narrow)).map((row) => row.skillName).toSorted()).toEqual(narrow);
    const checkpoint = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(checkpoint.destinations[JSON.stringify(["demo", "demo"])]).toBe("demo");
    if (revoke) {
      f.config.skills!.allowBundled = ["sibling"];
      expect((await f.sync(["sibling"])).map((row) => row.skillName)).toEqual(["sibling"]);
      await expect(fs.access(legacyHelper)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    const current = (await f.sync()).find((row) => row.skillName === "demo")!;
    expect(current.readPath).not.toBe(legacy!.readPath);
    expect(current.sourceRevision).toBe(f.revision);
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    if (collision) {
      const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
      const committed = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      const dispatch = refresh.syncSkillsFilesystem;
      const publication = vi
        .spyOn(refresh, "syncSkillsFilesystem")
        .mockImplementation(async (request, ...args) =>
          request.operation === "generation"
            ? { generation: { ok: false, error: "write-failed" } }
            : dispatch(request, ...args),
        );
      f.pending.mockClear();
      expect((await f.sync()).find((row) => row.skillName === "demo")).toEqual(current);
      expect(
        publication.mock.calls.filter(([request]) => request.operation === "generation"),
      ).toEqual([]);
      expect(f.pending).not.toHaveBeenCalled();
      expect(JSON.parse(await fs.readFile(manifestPath, "utf8")).runtime.legacyRetirements).toEqual(
        committed.runtime.legacyRetirements,
      );
      expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
      publication.mockRestore();
    }
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: await f.qualify(),
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    await expect(fs.access(legacyHelper)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(current.readPath, "utf8")).toContain("Packaged helper");
  },
);

it.each([
  { ordinaryName: "archive-tools", ordinaryExists: false },
  { ordinaryName: "archive-tools", ordinaryExists: true },
  { ordinaryName: "z-tools", ordinaryExists: false },
  { ordinaryName: "z-tools", ordinaryExists: true },
])(
  "keeps selected legacy and ordinary paths through cutover ($ordinaryName, existing=$ordinaryExists)",
  async ({ ordinaryName, ordinaryExists }) => {
    const f = await createFixture();
    const document = path.join(f.skill, "SKILL.md");
    const declaration = await fs.readFile(document, "utf8");
    await fs.writeFile(
      document,
      "---\nname: demo\ndescription: Historical helper\n---\nRun python3 helper.py.\n",
    );
    await fs.writeFile(path.join(f.skill, "helper.py"), "print('legacy')\n");
    const ordinary = path.join(f.workspace, "skills", "demo");
    const ordinaryDocument = `---\nname: ${ordinaryName}\ndescription: Ordinary workspace helper\n---\n`;
    const createOrdinary = async () => {
      await fs.mkdir(ordinary, { recursive: true });
      await fs.writeFile(path.join(ordinary, "SKILL.md"), ordinaryDocument);
    };
    if (ordinaryExists) {
      await createOrdinary();
    }
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const initial = await f.sync();
    const legacy = initial.find((row) => row.skillName === "demo")!;
    const previousOrdinary = initial.find((row) => row.skillName === ordinaryName);
    expect(Boolean(previousOrdinary)).toBe(ordinaryExists);
    const legacyHelper = path.join(path.dirname(legacy.readPath), "helper.py");

    await fs.writeFile(document, declaration);
    await fs.rm(path.join(f.skill, "helper.py"));
    if (!ordinaryExists) {
      await createOrdinary();
    }
    await f.publish();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const selected = [ordinaryName, "demo"].toSorted();

    const preflight = await f.sync(selected);
    expect(preflight.map((row) => row.skillName)).toEqual([ordinaryName]);
    const ordinaryPath = preflight[0]!.readPath;
    expect(ordinaryPath).not.toBe(legacy.readPath);
    if (previousOrdinary) {
      expect(ordinaryPath).toBe(previousOrdinary.readPath);
    }
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    expect(await fs.readFile(ordinaryPath, "utf8")).toBe(ordinaryDocument);
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: [],
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");

    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const current = await f.sync(selected);
    expect(current.map((row) => row.skillName).toSorted()).toEqual(selected);
    const replacement = current.find((row) => row.skillName === "demo")!;
    expect(replacement.readPath).not.toBe(legacy.readPath);
    expect(current.find((row) => row.skillName === ordinaryName)!.readPath).toBe(ordinaryPath);
    expect(await fs.readFile(legacyHelper, "utf8")).toBe("print('legacy')\n");
    await retireWorkspaceSkillGenerations({
      targetWorkspaceDir: f.target,
      qualified: await f.qualify(selected),
      assertCurrent: () => {},
      retire: async (run) => run(() => {}),
    });
    await expect(fs.access(legacyHelper)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(replacement.readPath, "utf8")).toContain("Packaged helper");
    const settled = await f.sync(selected);
    expect(settled.find((row) => row.skillName === "demo")!.readPath).toBe(replacement.readPath);
    expect(settled.find((row) => row.skillName === ordinaryName)!.readPath).toBe(ordinaryPath);
    expect(await fs.readdir(path.dirname(ordinaryPath))).toEqual(["SKILL.md"]);
    expect(await fs.readFile(ordinaryPath, "utf8")).toBe(ordinaryDocument);

    const dispatch = refresh.syncSkillsFilesystem;
    const cancelled = new Error("Cancelled after the durable in-progress checkpoint.");
    const interruption = vi
      .spyOn(refresh, "syncSkillsFilesystem")
      .mockImplementation(async (request, ...args) => {
        const result = await dispatch(request, ...args);
        if (request.operation === "manifest") {
          throw cancelled;
        }
        return result;
      });
    await expect(f.sync(selected)).rejects.toBe(cancelled);
    interruption.mockRestore();
    const checkpoint = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(checkpoint.skillsVersion).toBe(-1);
    expect(checkpoint.sourceVersion).toBe(-1);
    const resumed = await f.sync(selected);
    expect(resumed.find((row) => row.skillName === ordinaryName)!.readPath).toBe(ordinaryPath);
    expect(await fs.readFile(ordinaryPath, "utf8")).toBe(ordinaryDocument);
  },
);

it("does not assign a fresh pending runtime helper an ordinary destination", async () => {
  const f = await createFixture();
  const ordinary = path.join(f.workspace, "skills", "demo");
  await fs.mkdir(ordinary, { recursive: true });
  const document = "---\nname: z-tools\ndescription: Ordinary workspace helper\n---\n";
  await fs.writeFile(path.join(ordinary, "SKILL.md"), document);
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  const pending = await f.sync();
  expect(pending.map((row) => row.skillName)).toEqual(["z-tools"]);
  expect(path.basename(path.dirname(pending[0]!.readPath))).toBe("demo");
  const readManifest = async () =>
    JSON.parse(await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"));
  expect((await readManifest()).destinations['["demo","demo"]']).not.toEqual(expect.any(String));
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const admitted = await f.sync();
  expect(admitted.map((row) => row.skillName).toSorted()).toEqual(["demo", "z-tools"]);
  expect(admitted.find((row) => row.skillName === "z-tools")!.readPath).toBe(pending[0]!.readPath);
  expect(await fs.readFile(pending[0]!.readPath, "utf8")).toBe(document);
  expect((await readManifest()).runtime.legacyRetirements).toBeUndefined();
});

it("repairs a damaged helper beside the active copy without moving its healthy sibling", async () => {
  const f = await createFixture();
  const sibling = path.join(f.packageRoot, "skills", "sibling");
  await fs.cp(f.skill, sibling, { recursive: true });
  await fs.writeFile(
    path.join(sibling, "SKILL.md"),
    (await fs.readFile(path.join(f.skill, "SKILL.md"), "utf8")).replace(
      "name: demo",
      "name: sibling",
    ),
  );
  await f.publish();
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const initial = await f.sync();
  const damaged = initial.find((row) => row.skillName === "demo")!;
  const healthy = initial.find((row) => row.skillName === "sibling")!;
  const script = path.join(path.dirname(damaged.readPath), "helper.mjs");
  const bytes = await fs.readFile(script);
  await fs.rm(script);
  f.pending.mockClear();
  const repaired = await f.sync();
  const replacement = repaired.find((row) => row.skillName === "demo")!;
  expect(replacement.readPath).not.toBe(damaged.readPath);
  expect(repaired).toContainEqual(healthy);
  expect(f.pending).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(path.dirname(replacement.readPath), "helper.mjs"))).toEqual(
    bytes,
  );
  await expect(fs.access(script)).rejects.toMatchObject({ code: "ENOENT" });
  await fs.access(damaged.readPath);
  expect(await f.sync(["sibling"])).toEqual([healthy]);
  expect(await f.sync([])).toEqual([]);
  expect(await f.sync()).toEqual(repaired);
  await retireWorkspaceSkillGenerations({
    targetWorkspaceDir: f.target,
    qualified: await f.qualify(),
    assertCurrent: () => {},
    retire: async (run) => run(() => {}),
  });
  await expect(fs.access(damaged.readPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.sync()).toEqual(repaired);
});

it.each(["post-publication", "stage-mismatch"])(
  "does not commit a refused generation or discard its sibling (%s)",
  async (failure) => {
    const f = await createFixture();
    const sibling = path.join(f.packageRoot, "skills", "sibling");
    await fs.cp(f.skill, sibling, { recursive: true });
    await fs.writeFile(
      path.join(sibling, "SKILL.md"),
      (await fs.readFile(path.join(f.skill, "SKILL.md"), "utf8")).replace(
        "name: demo",
        "name: sibling",
      ),
    );
    await f.publish();
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    const dispatch = refresh.syncSkillsFilesystem;
    vi.spyOn(refresh, "syncSkillsFilesystem").mockImplementation(async (request, ...args) => {
      if (
        failure === "stage-mismatch" &&
        request.operation === "generation" &&
        path.basename(request.destination).startsWith("demo-")
      ) {
        return dispatch({ ...request, revision: "0".repeat(64) }, ...args);
      }
      const result = await dispatch(request, ...args);
      if (
        request.operation === "generation" &&
        path.basename(request.destination).startsWith("demo-")
      ) {
        await fs.rm(path.join(request.destination, "helper.mjs"));
      }
      return result;
    });
    const usage = await f.sync();
    expect(usage.map((row) => row.skillName)).toEqual(["sibling"]);
    expect(f.pending).toHaveBeenCalledWith(expect.stringMatching(/did not match/u), "demo");
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.target, "skills", ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.runtime.generations.map((row: { skillName: string }) => row.skillName)).toEqual(
      ["sibling"],
    );
    expect(manifest.destinations[JSON.stringify(["demo", "demo"])]).toBeUndefined();
  },
);

it("reports cold damage without selecting its path or hiding a ready sibling", async () => {
  const f = await createFixture();
  const document = path.join(f.skill, "SKILL.md");
  const originalDocument = await fs.readFile(document);
  const sibling = path.join(f.packageRoot, "skills", "sibling");
  await fs.cp(f.skill, sibling, { recursive: true });
  await fs.writeFile(
    path.join(sibling, "SKILL.md"),
    originalDocument.toString().replace("name: demo", "name: sibling"),
  );
  await f.publish();
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const initial = await f.sync();
  const damaged = initial.find((row) => row.skillName === "demo")!;
  const healthy = initial.find((row) => row.skillName === "sibling")!;
  const script = path.join(path.dirname(damaged.readPath), "helper.mjs");
  const originalScript = await fs.readFile(script);
  await fs.rm(document);
  await fs.rm(script);
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  f.pending.mockClear();
  expect(await f.sync(["demo", "sibling"])).toEqual([healthy]);
  expect(f.pending).toHaveBeenCalledWith(expect.stringMatching(/unavailable/u), "demo");
  await expect(fs.access(script)).rejects.toMatchObject({ code: "ENOENT" });
  f.pending.mockClear();
  expect(await f.sync(["sibling"])).toEqual([healthy]);
  expect(f.pending).not.toHaveBeenCalled();
  await fs.writeFile(document, originalDocument);
  await fs.writeFile(script, originalScript);
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  expect(await f.sync()).toEqual(initial);
});

it("maps explicit bundled selections through ready and retained source identities", async () => {
  const f = await createFixture();
  f.admission.mockResolvedValue({
    kind: "installed",
    image: "image",
    container: "container",
    family: "node",
    executable: "/usr/bin/node",
  });
  const explicit = recordExplicitSkillSelectionFileHost(
    { name: "demo-alias", path: path.join(f.skill, "SKILL.md") },
    "gateway",
  );
  for (const state of ["ready", "retained"]) {
    if (state === "retained") {
      await fs.rm(path.join(f.packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST));
      f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
    }
    const usage = await f.sync();
    expect(usage).toHaveLength(1);
    const mapped = resolveSandboxSkillRuntimeInputs({
      sandbox: {
        ...createAgentToolsSandboxContext({
          workspaceDir: f.workspace,
          skillsWorkspaceDir: f.target,
        }),
        skillsSelectionBound: true,
        skillUsagePaths: usage,
      },
      skillsAnchorWorkspace: f.workspace,
    });
    const selected = remapExplicitSkillSelectionPath(explicit, mapped.skillUsagePaths);
    expect(selected).toBe(mapped.skillUsagePaths![0]!.readPath);
    expect(selected).not.toBe(explicit.path);
    expect(selected).toContain(path.basename(path.dirname(usage[0]!.readPath)));
  }
});

it.each([
  ["bin/node", "x64"],
  ["LICENSE", "arm64"],
] as const)(
  "identifies a partial runtime containing only %s and leaves it intact on %s",
  async (remaining, arch) => {
    const f = await createFixture();
    const relative = path.posix.dirname(path.posix.dirname(sandboxNodeExecutable(arch)));
    const directory = path.join(f.target, "skills", relative);
    const retained = path.join(directory, remaining);
    await fs.mkdir(path.dirname(retained), { recursive: true });
    await fs.writeFile(retained, "retained", { mode: 0o555 });
    f.admission.mockImplementation(async ({ stage }) => {
      if (!stage) {
        throw new Error("Expected a runtime staging request");
      }
      await stage(arch, { signal: new AbortController().signal, timeoutMs: 30_000 });
      throw new Error("Unexpected replacement of the retained runtime");
    });
    expect(await f.sync()).toEqual([]);
    const reason = `Node incomplete. Stop Gateway and guests. Move ${relative} out of skills. Restart, retry.`;
    expect(f.pending).toHaveBeenCalledWith(reason, "demo");
    expect(reason.length).toBeLessThanOrEqual(180);
    expect(await fs.readFile(retained, "utf8")).toBe("retained");
  },
);

it("does not advertise missing packaged Node during a prompt-only sync", async () => {
  const f = await createFixture();
  const executable = path.posix.join("/workspace/skills", sandboxNodeExecutable("arm64"));
  f.admission.mockResolvedValueOnce({
    kind: "bundled",
    image: "image",
    container: "container",
    arch: "arm64",
    version: "24.24.0",
    executable,
  });
  const [original] = await f.sync();
  expect(original?.sourceRevision).toBe(f.revision);
  const operations = vi.spyOn(refresh, "syncSkillsFilesystem");
  expect(await f.sync()).toEqual([]);
  expect(f.pending).toHaveBeenCalledWith("Guest is stopped.", "demo");
  const verification = operations.mock.calls.find(
    ([request]) => request.operation === "verify-node",
  );
  expect(verification?.[4]).toMatchObject({ signal: expect.any(AbortSignal), timeoutMs: 30_000 });
  expect(operations.mock.calls.map(([request]) => request.operation)).not.toContain("stage-node");
  expect(await fs.readFile(original!.readPath, "utf8")).toContain(executable);
});

it.each(["bundled", "installed"] as const)(
  "requires a recognized packaged path for prompt-only retained %s runtime selection",
  async (kind) => {
    const f = await createFixture();
    f.admission.mockResolvedValue(
      kind === "bundled"
        ? {
            kind,
            image: "image",
            container: "container",
            arch: "arm64",
            version: "24.24.0",
            executable: "/workspace/skills/.openclaw-runtime/qualified/bin/node",
          }
        : {
            kind,
            image: "image",
            container: "container",
            family: "node",
            executable: "/usr/bin/node",
          },
    );
    const [original] = await f.sync();
    f.admission.mockResolvedValue({ kind: "pending", reason: "Guest is stopped." });
    f.pending.mockClear();
    const selected = await f.sync();
    expect(selected).toEqual(kind === "bundled" ? [] : [original]);
    if (kind === "bundled") {
      expect(f.pending).toHaveBeenCalledWith("Guest is stopped.", "demo");
    } else {
      expect(f.pending).not.toHaveBeenCalled();
    }
    expect(await fs.readFile(original!.readPath, "utf8")).toContain("Packaged helper");
  },
);

it.each([
  ["demo", "Demo"],
  ["sample", "ſample"],
])(
  "keeps an admitted legacy helper separate from an aliased ordinary destination: %s / %s",
  async (legacyName, ordinaryName) => {
    const f = await createFixture(legacyName);
    const document = path.join(f.skill, "SKILL.md");
    const declaration = await fs.readFile(document, "utf8");
    await fs.writeFile(
      document,
      "---\nname: demo\ndescription: Historical helper\n---\nRun python3 helper.py.\n",
    );
    await fs.writeFile(path.join(f.skill, "helper.py"), 'print("legacy");\n');
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const [legacy] = await f.sync();
    const legacyDirectory = path.dirname(legacy!.readPath);
    const legacyHelper = path.join(legacyDirectory, "helper.py");
    const held = await fs.open(legacyHelper, "r");
    try {
      const alias = await fs
        .stat(path.join(f.target, "skills", ordinaryName))
        .catch((error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          return undefined;
        });
      const caseInsensitive = alias?.ino === (await fs.stat(legacyDirectory)).ino;
      await fs.writeFile(document, declaration);
      await fs.rm(path.join(f.skill, "helper.py"));
      const ordinary = path.join(f.workspace, "skills", ordinaryName);
      const ordinaryDocument =
        "---\nname: archive-tools\ndescription: Ordinary case alias\n---\nRead the ordinary helper.\n";
      await fs.mkdir(ordinary, { recursive: true });
      await fs.writeFile(path.join(ordinary, "SKILL.md"), ordinaryDocument);
      await f.publish();
      await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
      const pending = await f.sync(["demo", "archive-tools"]);
      expect(await held.readFile("utf8")).toBe('print("legacy");\n');
      expect(pending.map((row) => row.skillName)).toEqual(["archive-tools"]);
      const current = pending[0]!;
      expect(path.basename(path.dirname(current.readPath))).toBe(
        caseInsensitive ? `${ordinaryName}-2` : ordinaryName,
      );
      expect((await fs.stat(path.dirname(current.readPath))).ino).not.toBe(
        (await fs.stat(legacyDirectory)).ino,
      );
      expect(await fs.readFile(current.readPath, "utf8")).toBe(ordinaryDocument);
      expect(await fs.readdir(path.dirname(current.readPath))).toEqual(["SKILL.md"]);
      f.admission.mockResolvedValue({
        kind: "installed",
        image: "image",
        container: "container",
        family: "node",
        executable: "/usr/bin/node",
      });
      const ready = await f.sync(["demo", "archive-tools"]);
      expect(ready.map((row) => row.skillName).toSorted()).toEqual(["archive-tools", "demo"]);
      expect(ready.find((row) => row.skillName === "archive-tools")).toEqual(current);
      expect(await fs.readFile(legacyHelper, "utf8")).toBe('print("legacy");\n');
    } finally {
      await held.close();
    }
  },
);

it.each([254, 255])(
  "keeps an overlong ordinary collision local to its copy: %s bytes",
  async (length) => {
    const f = await createFixture();
    f.admission.mockResolvedValue({
      kind: "installed",
      image: "image",
      container: "container",
      family: "node",
      executable: "/usr/bin/node",
    });
    for (const [directory, name] of [
      [path.join(f.workspace, "skills"), "archive-a"],
      [path.join(f.workspace, ".managed"), "archive-b"],
    ]) {
      const source = path.join(directory!, "x".repeat(length));
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(
        path.join(source, "SKILL.md"),
        `---\nname: ${name}\ndescription: Ordinary collision helper.\n---\n${name}\n`,
      );
    }
    await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
    const selected = await f.sync(["demo", "archive-a", "archive-b"]);
    expect(selected).toHaveLength(2);
    expect(selected.some((row) => row.skillName === "demo")).toBe(true);
    const ordinary = selected.find((row) => row.skillName !== "demo")!;
    expect(await fs.readFile(ordinary.readPath, "utf8")).toContain(ordinary.skillName);
    expect(path.basename(path.dirname(ordinary.readPath))).toBe("x".repeat(length));
  },
);

it("ignores a saved ordinary destination outside its existing basename contract", async () => {
  const f = await createFixture();
  const directory = path.join(f.workspace, "skills", "ordinary");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "SKILL.md"),
    "---\nname: archive-tools\ndescription: Ordinary helper.\n---\nRead the archive.\n",
  );
  await refresh.refreshSkillsDiscovery({ workspaceDir: f.workspace });
  const original = await f.sync(["archive-tools"]);
  expect(original).toHaveLength(1);
  const manifestPath = path.join(f.target, "skills", ".openclaw-sync.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const identity = Object.keys(manifest.destinations).find(
    (key) => manifest.destinations[key] === "ordinary",
  );
  expect(identity).toBeDefined();
  manifest.destinations[identity!] = ".gitignore/old";
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  expect(await f.sync(["archive-tools"])).toEqual(original);
});
