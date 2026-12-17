import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { callAgentHandler } from "../gateway/server-methods/agents-mutate.test-support.js";
import { agentsHandlers } from "../gateway/server-methods/agents.js";
import {
  readMemoryArtifactProvenance,
  recordMemoryArtifactWriteProvenance,
  reserveMemoryArtifactWriteProvenance,
} from "../memory/memory-artifact-provenance.js";
import { seedLegacyMemoryArtifactWrite } from "../memory/memory-artifact-provenance.legacy.test-support.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { classifyActiveMemoryWorkspacePaths } from "../plugins/memory-runtime.js";
import type { MemoryPluginRuntime } from "../plugins/memory-state.js";
import { clearMemoryPluginState, registerMemoryCapability } from "../plugins/memory-state.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { resolveBootstrapContextForRun } from "./bootstrap-files.js";
import {
  createMemoryWriteProvenanceObserver,
  withMemoryWriteProvenance,
} from "./memory-write-provenance.js";
import { createRemoteShellSandboxFsBridge } from "./sandbox/remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "./sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import {
  admitAgentWorkspaceMemoryResource,
  registerAgentWorkspaceAccess,
} from "./workspace-access.js";

const { createMemoryRuntime } = await vi.importActual<{
  createMemoryRuntime: (host: {
    runInBackgroundContext: <T>(run: () => T) => T;
  }) => MemoryPluginRuntime;
}>("../../extensions/memory-core/runtime-api.js");

afterEach(() => {
  clearMemoryPluginState();
  resetPluginStateStoreForTests();
});

const refuseSearch = async () => {
  throw new Error("Bootstrap must not open search");
};
const noSearchRuntime = (): MemoryPluginRuntime => ({
  getMemorySearchManager: refuseSearch,
  resolveMemoryBackendConfig: () => ({ backend: "builtin" }),
});

type MemoryPath = [path: string, origin: "agent" | "untrusted", source?: string | null];

it("preserves remote quarantine when its physical root becomes locally visible", () =>
  withStateDirEnv("bootstrap-late-shared-memory-", async ({ tempRoot }) => {
    registerMemoryCapability("memory-core", {
      runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
    });
    const workspaceDir = path.join(tempRoot, "workspace");
    const parentRoot = path.join(tempRoot, "parent");
    const physical = path.join(parentRoot, "memory", "nested");
    const siblingWorkspace = path.join(tempRoot, "sibling");
    const parentWorkspace = path.join(tempRoot, "parent-workspace");
    const peerWorkspace = path.join(tempRoot, "legacy-peer");
    await Promise.all(
      [workspaceDir, physical, siblingWorkspace, parentWorkspace, peerWorkspace].map((root) =>
        fs.mkdir(root, { recursive: true }),
      ),
    );
    const id = "test-node:late-shared-memory";
    const sourceBridge = (root: string) => {
      const host = createHostSandboxFsBridge(root);
      return {
        ...host,
        readFileWithSource: async (params: Parameters<typeof host.readFile>[0]) => ({
          data: await host.readFile(params),
          canonicalPath: path.join(root, params.filePath),
          workspaceRelativePath: params.filePath.replaceAll(path.sep, "/"),
        }),
      };
    };
    const bridge = sourceBridge(physical);
    const bind = (hostRoot?: string) =>
      registerAgentWorkspaceAccess(workspaceDir, {
        memoryResource: { version: 1, id, ...(hostRoot ? { hostRoot } : {}) },
        bridge,
      });
    let release = bind();
    const siblingId = "test-node:already-shared-memory";
    const parentId = "test-node:already-parent-memory";
    const releaseSibling = registerAgentWorkspaceAccess(siblingWorkspace, {
      memoryResource: { version: 1, id: siblingId, hostRoot: physical },
      bridge,
    });
    const parentAccess = {
      memoryResource: { version: 1, id: parentId, hostRoot: parentRoot },
      bridge: sourceBridge(parentRoot),
    } as const;
    let releaseParent = registerAgentWorkspaceAccess(parentWorkspace, parentAccess);
    let releasePeer: (() => void) | undefined;
    try {
      await admitAgentWorkspaceMemoryResource(siblingId);
      await admitAgentWorkspaceMemoryResource(parentId);
      await fs.mkdir(path.join(physical, "memory"));
      await recordMemoryArtifactWriteProvenance({
        workspaceDir: parentWorkspace,
        relativePath: "memory/nested/memory/daily.md",
        contentBefore: "",
        contentAfter: "parent quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      await fs.writeFile(path.join(physical, "memory/daily.md"), "parent quarantine");
      await recordMemoryArtifactWriteProvenance({
        workspaceDir: parentWorkspace,
        relativePath: "memory/nested/USER.md",
        contentBefore: "",
        contentAfter: "parent user quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      await fs.writeFile(
        path.join(physical, "USER.md"),
        "parent user quarantine plus external append",
      );
      await recordMemoryArtifactWriteProvenance({
        workspaceDir,
        relativePath: "MEMORY.md",
        contentBefore: "",
        contentAfter: "remote quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      await fs.writeFile(path.join(physical, "MEMORY.md"), "remote quarantine");
      await recordMemoryArtifactWriteProvenance({
        workspaceDir,
        relativePath: "users/alice/USER.md",
        contentBefore: "",
        contentAfter: "hash-scoped quarantine",
        originClass: "untrusted",
        observedAt: 2,
      });
      await fs.mkdir(path.join(physical, "users/alice"), { recursive: true });
      await fs.writeFile(path.join(physical, "users/alice/USER.md"), "hash-scoped quarantine");
      await seedLegacyMemoryArtifactWrite({
        workspaceDir: peerWorkspace,
        relativePath: "memory/peer.md",
        contentBefore: "",
        contentAfter: "legacy peer quarantine",
        originClass: "untrusted",
        observedAt: 3,
      });
      await fs.writeFile(path.join(physical, "memory/peer.md"), "legacy peer quarantine");
      releasePeer = registerAgentWorkspaceAccess(peerWorkspace, {
        memoryResource: { version: 1, id: "test-node:late-legacy-peer", hostRoot: physical },
        bridge,
      });
      release();
      release = bind(physical);
      const load = async (root: string) =>
        (
          await resolveBootstrapContextForRun({
            workspaceDir: root,
            config: { agents: { defaults: { workspace: root } } },
            agentId: "main",
          })
        ).contextFiles.filter((file) => /(?:MEMORY|USER)\.md$/.test(file.path));
      expect(await load(physical)).toEqual([]);
      expect(await load(siblingWorkspace)).toEqual([]);
      await admitAgentWorkspaceMemoryResource(id);
      expect(await load(workspaceDir)).toEqual([]);
      expect(await load(physical)).toEqual([]);
      expect(await load(siblingWorkspace)).toEqual([]);
      expect(
        (await readMemoryArtifactProvenance({ workspaceDir, relativePath: "USER.md" }))
          ?.originClass,
      ).toBe("untrusted");
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: parentWorkspace,
            relativePath: "memory/nested/MEMORY.md",
          })
        )?.originClass,
      ).toBe("untrusted");
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir,
            relativePath: "memory/daily.md",
          })
        )?.originClass,
      ).toBe("untrusted");
      resetPluginStateStoreForTests();
      expect(await load(physical)).toEqual([]);
      expect(
        (
          await readMemoryArtifactProvenance({
            workspaceDir: siblingWorkspace,
            relativePath: "memory/peer.md",
          })
        )?.originClass,
      ).toBe("untrusted");
      await fs.writeFile(path.join(physical, "users/alice/USER.md"), "owner replacement");
      releaseParent();
      releaseParent = registerAgentWorkspaceAccess(parentWorkspace, parentAccess);
      await admitAgentWorkspaceMemoryResource(parentId);
      expect(
        (await readMemoryArtifactProvenance({ workspaceDir, relativePath: "users/alice/USER.md" }))
          ?.originClass,
      ).not.toBe("untrusted");
    } finally {
      releasePeer?.();
      releaseParent();
      releaseSibling();
      release();
    }
  }));

it.each(["sandbox", "remote shared", "host", "disconnected host", "alternate host"] as const)(
  "quarantines canonical shared memory through %s writes",
  (mode) =>
    withStateDirEnv("bootstrap-shared-memory-provenance-", async ({ tempRoot }) => {
      registerMemoryCapability("memory-core", {
        runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
      });
      const workspaceDir = path.join(tempRoot, "workspace");
      const siblingWorkspace = path.join(tempRoot, "sibling");
      await Promise.all([workspaceDir, siblingWorkspace].map((root) => fs.mkdir(root)));
      await recordMemoryArtifactWriteProvenance({
        workspaceDir,
        relativePath: "MEMORY.md",
        contentBefore: "",
        contentAfter: "preexisting local quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "preexisting local quarantine");
      const hostBridge = createHostSandboxFsBridge(workspaceDir);
      const memoryResource = {
        version: 1 as const,
        id: "test-node:shared",
        hostRoot: workspaceDir,
      };
      const bridge = {
        ...hostBridge,
        readFileWithSource: async (params: Parameters<typeof hostBridge.readFile>[0]) => {
          const resolved = hostBridge.resolvePath(params);
          const data = await hostBridge.readFile(params);
          return {
            data,
            canonicalPath: await fs.realpath(resolved.hostPath!),
            workspaceRelativePath: resolved.relativePath,
          };
        },
        resolvePath: (params: Parameters<typeof hostBridge.resolvePath>[0]) => {
          const resolved = hostBridge.resolvePath(params);
          return mode === "remote shared" ? { ...resolved, hostPath: undefined } : resolved;
        },
        resolveMemoryResource: ({ filePath, cwd }: { filePath: string; cwd?: string }) => ({
          ...memoryResource,
          relativePath: hostBridge.resolvePath({ filePath, cwd }).relativePath,
        }),
      };
      const bind = () => registerAgentWorkspaceAccess(workspaceDir, { memoryResource, bridge });
      let release = bind();
      const releaseSibling = registerAgentWorkspaceAccess(siblingWorkspace, {
        memoryResource: { ...memoryResource, id: "other-provider:shared" },
        bridge,
      });
      const toolWorkspace = mode === "alternate host" ? tempRoot : workspaceDir;
      const toolPath = mode === "alternate host" ? "workspace/MEMORY.md" : "MEMORY.md";
      const config = {
        agents: { defaults: { workspace: workspaceDir } },
        tools: { codeMode: false, toolSearch: false, exec: { applyPatch: { enabled: true } } },
      };
      const load = async (selectedWorkspace = workspaceDir) =>
        (
          await resolveBootstrapContextForRun({
            workspaceDir: selectedWorkspace,
            config,
            agentId: "main",
          })
        ).contextFiles
          .filter((file) => file.path.endsWith("MEMORY.md"))
          .map((file) => file.content);
      const call = async (senderIsOwner: boolean, name: string, args: unknown) => {
        const tool = createOpenClawCodingTools({
          config,
          workspaceDir: toolWorkspace,
          senderIsOwner,
          agentId: "main",
          sessionKey: "agent:main:shared-provenance",
          modelProvider: "openai",
          modelId: "gpt-4.1",
          sandbox:
            mode === "sandbox" || mode === "remote shared"
              ? createSandboxTestContext({
                  overrides: { workspaceDir, agentWorkspaceDir: workspaceDir, fsBridge: bridge },
                })
              : undefined,
          toolConstructionPlan: {
            includeBaseCodingTools: true,
            includeShellTools: true,
            includeChannelTools: false,
            includeOpenClawTools: false,
            includePluginTools: false,
          },
        }).find((candidate) => candidate.name === name);
        expect(tool).toBeDefined();
        await tool!.execute("shared-memory-provenance", args);
      };
      const address = { workspaceDir, relativePath: "MEMORY.md" };
      try {
        expect(await load()).toEqual([]);
        expect(await load(siblingWorkspace)).toEqual([]);
        await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "owner note");
        expect(await load()).toEqual(["owner note"]);
        expect(await load(siblingWorkspace)).toEqual(["owner note"]);
        if (mode === "disconnected host") {
          release();
        }
        await call(false, "write", { path: toolPath, content: "shared quarantine" });
        if (mode === "disconnected host") {
          release = bind();
        }
        expect(await load()).toEqual([]);
        expect(await load(siblingWorkspace)).toEqual([]);
        expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
        expect(
          (await readMemoryArtifactProvenance({ ...address, resourceId: null }))?.originClass,
        ).toBe("untrusted");
        await call(false, "apply_patch", {
          input: `*** Begin Patch\n*** Delete File: ${toolPath}\n*** End Patch`,
        });
        expect(await readMemoryArtifactProvenance(address)).toBeUndefined();
        expect(
          await readMemoryArtifactProvenance({ ...address, workspaceDir: siblingWorkspace }),
        ).toBeUndefined();
        expect(
          await readMemoryArtifactProvenance({ ...address, resourceId: null }),
        ).toBeUndefined();
        await call(true, "write", { path: toolPath, content: "reviewed owner note" });
        expect(await load()).toEqual(["reviewed owner note"]);
        expect(await load(siblingWorkspace)).toEqual(["reviewed owner note"]);
      } finally {
        releaseSibling();
        release();
      }
    }),
);

it.runIf(process.platform !== "win32")(
  "keeps host and authoritative remote memory quarantines independent through restart and rebind",
  () =>
    withStateDirEnv("bootstrap-remote-memory-provenance-", async ({ tempRoot }) => {
      registerMemoryCapability("memory-core", {
        runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
      });
      const host = path.join(tempRoot, "host");
      const remote = path.join(tempRoot, "remote");
      const taskWorkspace = path.join(tempRoot, "task");
      const other = path.join(tempRoot, "other");
      const cross = path.join(tempRoot, "cross");
      const crossHost = path.join(tempRoot, "cross-host");
      await Promise.all(
        [host, remote, other, taskWorkspace, cross, crossHost].map((root) => fs.mkdir(root)),
      );
      const address = { workspaceDir: host, relativePath: "MEMORY.md" };
      await seedLegacyMemoryArtifactWrite({
        ...address,
        contentBefore: "",
        contentAfter: "host quarantine",
        originClass: "untrusted",
        observedAt: 1,
      });
      await fs.writeFile(path.join(host, "MEMORY.md"), "host quarantine");
      await fs.writeFile(path.join(remote, "MEMORY.md"), "host quarantine");
      await fs.writeFile(path.join(other, "MEMORY.md"), "other owner note");
      const original = await readMemoryArtifactProvenance(address);
      const config = {
        agents: { defaults: { workspace: host } },
        tools: { codeMode: false, toolSearch: false, exec: { applyPatch: { enabled: true } } },
      };
      const bridgeFor = (remoteRoot: string) =>
        createRemoteShellSandboxFsBridge({
          sandbox: createSandboxTestContext({
            overrides: { workspaceDir: taskWorkspace, agentWorkspaceDir: taskWorkspace },
          }),
          runtime: {
            remoteWorkspaceDir: remoteRoot,
            remoteAgentWorkspaceDir: remoteRoot,
            resolveMemoryResource: (remotePath) => ({
              version: 1,
              id: `test-node:${path.basename(remoteRoot)}`,
              relativePath: path.relative(remoteRoot, remotePath).split(path.sep).join("/"),
            }),
            runRemoteShellScript: createLocalRemoteShellScriptRunner(),
          },
        });
      const bridge = bridgeFor(remote);
      let release = registerAgentWorkspaceAccess(host, {
        memoryResource: { version: 1, id: "test-node:remote" },
        bridge,
      });
      const load = async () =>
        (
          await resolveBootstrapContextForRun({
            workspaceDir: host,
            config,
            agentId: "main",
            sessionKey: "agent:main:remote-provenance",
          })
        ).contextFiles
          .filter((file) => file.path.endsWith("MEMORY.md"))
          .map((file) => file.content);
      const build = (senderIsOwner: boolean, selectedBridge = bridge) =>
        createOpenClawCodingTools({
          config,
          workspaceDir: host,
          senderIsOwner,
          agentId: "main",
          sessionKey: "agent:main:remote-provenance",
          modelProvider: "openai",
          modelId: "gpt-4.1",
          sandbox: createSandboxTestContext({
            overrides: {
              workspaceDir: taskWorkspace,
              agentWorkspaceDir: taskWorkspace,
              containerWorkdir: "/workspace",
              fsBridge: selectedBridge,
            },
          }),
          toolConstructionPlan: {
            includeBaseCodingTools: true,
            includeShellTools: true,
            includeChannelTools: false,
            includeOpenClawTools: false,
            includePluginTools: false,
          },
        });
      const call = async (owner: boolean, name: string, args: unknown, selectedBridge = bridge) => {
        const tool = build(owner, selectedBridge).find((candidate) => candidate.name === name);
        expect(tool).toBeDefined();
        await tool!.execute("remote-memory-provenance", args);
      };
      try {
        expect(await load()).toEqual([]);
        await call(false, "write", { path: "MEMORY.md", content: "remote quarantine" });
        expect(await load()).toEqual([]);
        expect((await readMemoryArtifactProvenance(address))?.originClass).toBe("untrusted");
        expect(await readMemoryArtifactProvenance({ ...address, resourceId: null })).toEqual(
          original,
        );
        await fs.writeFile(path.join(cross, "MEMORY.md"), "cross owner note");
        const crossBridge = bridgeFor(cross);
        const releaseCross = registerAgentWorkspaceAccess(crossHost, {
          memoryResource: { version: 1, id: "test-node:cross" },
          bridge: crossBridge,
        });
        try {
          await call(
            false,
            "write",
            { path: "MEMORY.md", content: "cross quarantine" },
            crossBridge,
          );
          expect(
            (
              await readMemoryArtifactProvenance({
                workspaceDir: crossHost,
                relativePath: "MEMORY.md",
              })
            )?.originClass,
          ).toBe("untrusted");
          const crossContext = await resolveBootstrapContextForRun({
            workspaceDir: crossHost,
            config: { agents: { defaults: { workspace: crossHost } } },
            agentId: "main",
          });
          expect(
            crossContext.contextFiles.filter((file) => file.path.endsWith("MEMORY.md")),
          ).toEqual([]);
        } finally {
          releaseCross();
        }
        release();
        release = registerAgentWorkspaceAccess(host, {
          memoryResource: { version: 1, id: "test-node:remote" },
          bridge: {
            readFile: async () => {
              throw new Error("File Transfer disconnected");
            },
            writeFile: (params) => bridge.writeFile(params),
            stat: (params) => bridge.stat(params),
          },
        });
        await call(false, "write", { path: "MEMORY.md", content: "sandbox still reachable" });
        release();
        release = registerAgentWorkspaceAccess(host, {
          memoryResource: { version: 1, id: "test-node:remote" },
          bridge,
        });
        expect(await load()).toEqual([]);
        await reserveMemoryArtifactWriteProvenance({
          ...address,
          contentBefore: "sandbox still reachable",
          contentAfter: "interrupted remote publication",
          originClass: "untrusted",
          observedAt: 2,
        });
        await fs.writeFile(path.join(remote, "MEMORY.md"), "interrupted remote");
        resetPluginStateStoreForTests();
        expect(await load()).toEqual([]);
        await fs.writeFile(path.join(remote, "MEMORY.md"), "externally reviewed replacement");
        expect(await load()).toEqual([]);
        await call(false, "apply_patch", {
          input: "*** Begin Patch\n*** Delete File: MEMORY.md\n*** End Patch",
        });
        expect(await readMemoryArtifactProvenance(address)).toBeUndefined();
        expect(await readMemoryArtifactProvenance({ ...address, resourceId: null })).toEqual(
          original,
        );
        await call(true, "write", { path: "MEMORY.md", content: "remote owner note" });
        expect(await load()).toEqual(["remote owner note"]);
        release();
        resetPluginStateStoreForTests();
        release = registerAgentWorkspaceAccess(host, {
          memoryResource: { version: 1, id: "test-node:remote" },
          bridge,
        });
        expect(await load()).toEqual(["remote owner note"]);
        release();
        const otherBridge = bridgeFor(other);
        release = registerAgentWorkspaceAccess(host, {
          memoryResource: { version: 1, id: "test-node:other" },
          bridge: otherBridge,
        });
        expect(await load()).toEqual(["other owner note"]);
        await call(false, "write", { path: "MEMORY.md", content: "other quarantine" }, otherBridge);
        expect(await load()).toEqual([]);
        release();
        release = registerAgentWorkspaceAccess(host, {
          memoryResource: { version: 1, id: "test-node:remote" },
          bridge,
        });
        expect(await load()).toEqual(["remote owner note"]);
        expect(await fs.readFile(path.join(host, "MEMORY.md"), "utf8")).toBe("host quarantine");
        expect(await readMemoryArtifactProvenance({ ...address, resourceId: null })).toEqual(
          original,
        );
      } finally {
        release();
      }
    }),
);

it.each(["agent", "worktree", "roster-less worktree"] as const)(
  "loads configured personal instructions in %s sessions and quarantines untrusted writes",
  (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      registerMemoryCapability("memory-core", {
        runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
      });
      const workspaceDir = state.statePath("workspace");
      const profile = ensureProfileForEmail("person@example.test");
      ensureProfileForEmail("other@example.test");
      const personalFile = path.join(workspaceDir, "users", profile.id, "USER.md");
      await fs.mkdir(path.dirname(personalFile), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "USER.md"), "Shared preferences");
      await fs.writeFile(personalFile, "Personal preferences");
      const worktree = mode !== "agent";
      const bootstrapDir = worktree ? state.statePath("task") : workspaceDir;
      if (worktree) {
        const decoy = path.join(bootstrapDir, "users", profile.id, "USER.md");
        await fs.mkdir(path.dirname(decoy), { recursive: true });
        await fs.writeFile(decoy, "Worktree profile must not override saved preferences");
        await fs.writeFile(path.join(bootstrapDir, "USER.md"), "Shared preferences");
        await fs.writeFile(path.join(bootstrapDir, "AGENTS.md"), "Task project instructions");
        await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "Canonical soul must stay out");
      }
      const warnings: string[] = [];
      const load = async () => {
        const { contextFiles } = await resolveBootstrapContextForRun({
          workspaceDir: bootstrapDir,
          config:
            mode === "roster-less worktree"
              ? { agents: { defaults: { workspace: workspaceDir } } }
              : { agents: { entries: { main: { workspace: workspaceDir } } } },
          agentId: "main",
          sessionKey: "agent:main:person",
          bootstrapUserProfileId: profile.id,
          warn: (message) => warnings.push(message),
        });
        if (worktree) {
          expect(contextFiles.some((file) => file.content === "Task project instructions")).toBe(
            true,
          );
          expect(contextFiles.some((file) => file.content === "Canonical soul must stay out")).toBe(
            false,
          );
        }
        return contextFiles
          .filter((file) => file.path.endsWith("USER.md"))
          .map((file) => file.content);
      };
      expect(await load()).toEqual(["Shared preferences", "Personal preferences"]);
      expect(warnings).toEqual([]);
      const operations = withMemoryWriteProvenance(
        {
          readFile: (file, signal?: AbortSignal) => fs.readFile(file, { signal }),
          writeFile: (file, content, signal?: AbortSignal) =>
            fs.writeFile(file, content, { signal }),
        },
        createMemoryWriteProvenanceObserver({
          mutationRoot: workspaceDir,
          workspaceDir,
          resolveOriginClass: () => "untrusted",
        }),
      );
      await operations.writeFile(personalFile, "Untrusted preferences");
      expect(await load()).toEqual(["Shared preferences"]);
    }),
);
it("loads the shared USER.md only for agents that opt in", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    registerMemoryCapability("memory-core", {
      runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
    });
    const sharedUserDir = state.statePath("shared");
    await fs.mkdir(sharedUserDir, { recursive: true });
    await fs.writeFile(path.join(sharedUserDir, "USER.md"), "Shared preferences");
    const workspaces = Object.fromEntries(
      await Promise.all(
        ["alpha", "beta", "gamma"].map(async (id) => {
          const workspace = state.statePath(`workspace-${id}`);
          await fs.mkdir(workspace, { recursive: true });
          await fs.writeFile(path.join(workspace, "USER.md"), `${id} workspace preferences`);
          return [id, workspace] as const;
        }),
      ),
    );
    const config = {
      agents: {
        entries: {
          alpha: { workspace: workspaces.alpha, sharedUserDir },
          beta: { workspace: workspaces.beta, sharedUserDir },
          gamma: { workspace: workspaces.gamma },
        },
      },
    };
    const load = async (agentId: string) =>
      (
        await resolveBootstrapContextForRun({
          workspaceDir: workspaces[agentId]!,
          config,
          agentId,
          sessionKey: `agent:${agentId}:main`,
        })
      ).contextFiles.filter((file) => file.path.endsWith("USER.md"));
    expect(await load("alpha")).toEqual([
      { path: path.join(sharedUserDir, "USER.md"), content: "Shared preferences" },
    ]);
    expect((await load("beta")).map((file) => file.content)).toEqual(["Shared preferences"]);
    expect((await load("gamma")).map((file) => file.content)).toEqual([
      "gamma workspace preferences",
    ]);
  }));
it("restores USER.md to automatic context when the owner saves an edit", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    registerMemoryCapability("memory-core", {
      runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
    });
    const workspaceDir = state.statePath("workspace");
    const userFile = path.join(workspaceDir, "USER.md");
    await fs.mkdir(workspaceDir, { recursive: true });
    const config = { agents: { defaults: { workspace: workspaceDir } } };
    const load = async () =>
      (await resolveBootstrapContextForRun({ workspaceDir, config, agentId: "main" })).contextFiles
        .filter((file) => file.path.endsWith("USER.md"))
        .map((file) => file.content);
    let origin: "agent" | "untrusted" = "agent";
    const agentWrite = withMemoryWriteProvenance(
      {
        readFile: (file, signal?: AbortSignal) => fs.readFile(file, { signal }),
        writeFile: (file, content, signal?: AbortSignal) => fs.writeFile(file, content, { signal }),
      },
      createMemoryWriteProvenanceObserver({
        mutationRoot: workspaceDir,
        workspaceDir,
        resolveOriginClass: () => origin,
      }),
    ).writeFile;
    const controlUiSave = async (content: string) => {
      const respond = await callAgentHandler(
        agentsHandlers["agents.files.set"]!,
        "agents.files.set",
        { agentId: "main", name: "USER.md", content },
        { context: { getRuntimeConfig: () => config, broadcast: () => {} } as never },
      );
      expect(respond.mock.calls[0]?.[0]).toBe(true);
    };

    await agentWrite(userFile, "Prefers tea");
    await controlUiSave("Prefers green tea");
    await agentWrite(userFile, "Prefers green tea at 9");
    expect(await load()).toEqual(["Prefers green tea at 9"]);

    origin = "untrusted";
    await agentWrite(userFile, "Injected preference");
    expect(await load()).toEqual([]);
    origin = "agent";
    await agentWrite(userFile, "Injected preference, kept");
    expect(await load()).toEqual([]);
    await controlUiSave("Reviewed preference");
    expect(await load()).toEqual(["Reviewed preference"]);
  }));
it.each(["local", "remote", "legacy"] as const)(
  "classifies %s paths without trusting aliases, missing files, or local decoys",
  (mode) =>
    withStateDirEnv("bootstrap-memory-paths-", async ({ tempRoot }) => {
      const remote = mode !== "local";
      const workspaceDir = path.join(tempRoot, remote ? "gateway-decoy" : "workspace");
      const file = (name: string) => path.join(workspaceDir, name);
      await fs.mkdir(workspaceDir);
      await fs.writeFile(file("MEMORY.md"), remote ? "Local decoy" : "Trusted memory");
      let paths: MemoryPath[];
      if (remote) {
        await fs.writeFile(file("USER.md"), "Local decoy");
        const invalid = [
          "../USER.md",
          "/USER.md",
          "C:\\USER.md",
          "memory/./note.md",
          "memory/bad\0.md",
          "memory/dreaming/note.md",
        ];
        paths = [
          ["USER.md", "agent", "USER.md"],
          ["MEMORY.md", "untrusted"],
          ["alias/MEMORY.md", "untrusted", "memory/tainted.md"],
          ["missing/MEMORY.md", "untrusted", null],
          ...invalid.map((name): MemoryPath => [name, "untrusted", name]),
        ];
      } else {
        const outside = path.join(tempRoot, "USER.md");
        await fs.mkdir(file("memory"));
        await fs.writeFile(file("memory/tainted.md"), "Untrusted fixture");
        await fs.writeFile(outside, "Outside profile");
        await fs.symlink(file("memory/tainted.md"), file("USER.md"));
        await fs.symlink(outside, file("memory/escape.md"));
        paths = [
          ["USER.md", "untrusted"],
          ["MEMORY.md", "agent"],
          ["memory/escape.md", "untrusted"],
          ["memory/missing.md", "untrusted"],
        ];
      }
      await recordMemoryArtifactWriteProvenance({
        workspaceDir,
        relativePath: "memory/tainted.md",
        contentBefore: "",
        contentAfter: "Untrusted fixture",
        originClass: "untrusted",
        observedAt: 1,
      });
      const runtime = noSearchRuntime();
      if (mode === "legacy") {
        runtime.classifyWorkspaceMemoryPaths = refuseSearch;
      }
      registerMemoryCapability("memory-fixture", { runtime });
      const readSources = remote
        ? paths
            .filter((entry) => entry[2] !== null)
            .map(([relativePath, , canonicalRelativePath]) => ({
              relativePath,
              canonicalRelativePath: canonicalRelativePath ?? undefined,
            }))
        : undefined;
      const result = await classifyActiveMemoryWorkspacePaths({
        cfg: {},
        agentId: "main",
        workspaceDir,
        relativePaths: paths.map(([relativePath]) => relativePath),
        readSources,
      });
      const classifications = paths.map(([relativePath, originClass]) => ({
        relativePath,
        originClass,
      }));
      expect(result).toEqual({ status: "classified", classifications });
    }),
);
