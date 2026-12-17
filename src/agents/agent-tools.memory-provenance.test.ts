import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  readMemoryArtifactProvenance,
  recordMemoryArtifactWriteProvenance,
} from "../memory/memory-artifact-provenance.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import {
  createHostSandboxFsBridge,
  createSandboxFsBridgeFromResolver,
} from "./test-helpers/host-sandbox-fs-bridge.js";
import { registerAgentWorkspaceAccess } from "./workspace-access.js";

afterEach(() => resetPluginStateStoreForTests());

it("keeps an alternate local workspace from rewriting configured workspace provenance", async () => {
  await withStateDirEnv("openclaw-alternate-memory-", async ({ tempRoot }) => {
    const configured = path.join(tempRoot, "configured");
    const alternate = path.join(tempRoot, "alternate");
    await Promise.all([configured, alternate].map((root) => fs.mkdir(root)));
    const address = { workspaceDir: configured, relativePath: "MEMORY.md" };
    await recordMemoryArtifactWriteProvenance({
      ...address,
      contentBefore: "",
      contentAfter: "configured quarantine",
      originClass: "untrusted",
      observedAt: 1,
    });
    await fs.writeFile(path.join(configured, "MEMORY.md"), "configured quarantine");
    const original = await readMemoryArtifactProvenance(address);
    const tools = createOpenClawCodingTools({
      config: {
        agents: { defaults: { workspace: configured } },
        tools: { codeMode: false, toolSearch: false },
      },
      workspaceDir: alternate,
      senderIsOwner: false,
      agentId: "main",
      sessionKey: "agent:main:alternate-memory",
      toolConstructionPlan: {
        includeBaseCodingTools: true,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: false,
        includePluginTools: false,
      },
    });
    const write = tools.find((tool) => tool.name === "write");
    expect(write).toBeDefined();
    await write!.execute("alternate-memory", {
      path: "MEMORY.md",
      content: "alternate quarantine",
    });
    expect(await readMemoryArtifactProvenance(address)).toEqual(original);
    expect(
      (await readMemoryArtifactProvenance({ workspaceDir: alternate, relativePath: "MEMORY.md" }))
        ?.originClass,
    ).toBe("untrusted");
  });
});

it.each(["local", "shared", "separate-remote", "other-canonical"] as const)(
  "keeps %s memory writes available when the canonical node is offline",
  async (mode) => {
    await withStateDirEnv("openclaw-local-memory-offline-", async ({ tempRoot }) => {
      const hostBridge = createHostSandboxFsBridge(tempRoot);
      const separate = mode === "separate-remote" || mode === "other-canonical";
      const targetRoot = separate ? path.join(tempRoot, "remote") : tempRoot;
      await fs.mkdir(targetRoot, { recursive: true });
      const remoteBridge = createSandboxFsBridgeFromResolver((filePath, cwd) => {
        const resolved = hostBridge.resolvePath({ filePath, cwd });
        return { ...resolved, hostPath: path.join(targetRoot, resolved.relativePath) };
      });
      const selectedBridge = separate
        ? {
            ...remoteBridge,
            resolvePath: (params: Parameters<typeof hostBridge.resolvePath>[0]) => ({
              ...hostBridge.resolvePath(params),
              hostPath: undefined,
            }),
            ...(mode === "other-canonical"
              ? {
                  resolveMemoryResource: ({
                    filePath,
                    cwd,
                  }: {
                    filePath: string;
                    cwd?: string;
                  }) => ({
                    version: 1 as const,
                    id: "test-node:different-resource",
                    relativePath: hostBridge.resolvePath({ filePath, cwd }).relativePath,
                  }),
                }
              : {}),
          }
        : hostBridge;
      const release = registerAgentWorkspaceAccess(tempRoot, {
        memoryResource: { version: 1, id: "test-node:offline" },
        bridge: {
          readFile: async () => {
            throw new Error("Node offline");
          },
          writeFile: async () => {
            throw new Error("Node offline");
          },
          stat: async () => {
            throw new Error("Node offline");
          },
        },
      });
      const releaseOther =
        mode === "other-canonical"
          ? registerAgentWorkspaceAccess(targetRoot, {
              memoryResource: { version: 1, id: "test-node:different-resource" },
              bridge: remoteBridge,
            })
          : undefined;
      try {
        const tools = createOpenClawCodingTools({
          config: {
            agents: { defaults: { workspace: tempRoot } },
            tools: { codeMode: false, toolSearch: false, exec: { applyPatch: { enabled: true } } },
          },
          workspaceDir: tempRoot,
          senderIsOwner: false,
          agentId: "main",
          sessionKey: "agent:main:offline-memory",
          modelProvider: "openai",
          modelId: "gpt-4.1",
          sandbox:
            mode !== "local"
              ? createSandboxTestContext({
                  overrides: {
                    workspaceDir: tempRoot,
                    agentWorkspaceDir: tempRoot,
                    containerWorkdir: "/workspace",
                    fsBridge: selectedBridge,
                  },
                })
              : undefined,
          toolConstructionPlan: {
            includeBaseCodingTools: true,
            includeShellTools: true,
            includeChannelTools: false,
            includeOpenClawTools: false,
            includePluginTools: false,
          },
        });
        const call = async (name: string, args: unknown) => {
          const tool = tools.find((candidate) => candidate.name === name);
          expect(tool).toBeDefined();
          await tool!.execute("offline-memory", args);
        };
        const address = { workspaceDir: tempRoot, relativePath: "MEMORY.md", resourceId: null };
        await call("write", { path: "MEMORY.md", content: "local quarantine\n" });
        expect(await fs.readFile(path.join(targetRoot, "MEMORY.md"), "utf8")).toBe(
          "local quarantine\n",
        );
        expect((await readMemoryArtifactProvenance(address))?.originClass).toBe(
          separate ? undefined : "untrusted",
        );
        if (mode === "other-canonical") {
          expect(
            (
              await readMemoryArtifactProvenance({
                workspaceDir: targetRoot,
                relativePath: "MEMORY.md",
              })
            )?.originClass,
          ).toBe("untrusted");
        }
        await call("apply_patch", {
          input: "*** Begin Patch\n*** Delete File: MEMORY.md\n*** End Patch",
        });
        await expect(fs.stat(path.join(targetRoot, "MEMORY.md"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readMemoryArtifactProvenance(address)).toBeUndefined();
      } finally {
        releaseOther?.();
        release();
      }
    });
  },
);

it.each(["remote-only", "matching host path", "alternate host root", "shared"] as const)(
  "records only local content changes through a %s sandbox",
  async (mode) => {
    await withStateDirEnv("openclaw-tool-memory-provenance-", async ({ tempRoot }) => {
      const host = path.join(tempRoot, "host");
      const remote = path.join(tempRoot, "remote");
      await fs.mkdir(host);
      await fs.mkdir(remote);
      const hostBridge = createHostSandboxFsBridge(host);
      const remoteBridge = createSandboxFsBridgeFromResolver((filePath, cwd) => {
        const address = hostBridge.resolvePath({ filePath, cwd });
        return { ...address, hostPath: path.join(remote, address.relativePath) };
      });
      const bridge =
        mode === "shared"
          ? hostBridge
          : mode === "alternate host root"
            ? remoteBridge
            : {
                ...remoteBridge,
                resolvePath: (params: Parameters<typeof hostBridge.resolvePath>[0]) => ({
                  ...hostBridge.resolvePath(params),
                  hostPath:
                    mode === "matching host path"
                      ? hostBridge.resolvePath(params).hostPath
                      : undefined,
                }),
              };
      const sandbox = createSandboxTestContext({
        overrides: {
          workspaceDir: host,
          agentWorkspaceDir: host,
          containerWorkdir: "/workspace",
          fsBridge: bridge,
        },
      });
      const config = {
        agents: { defaults: { workspace: host } },
        tools: {
          codeMode: false,
          toolSearch: false,
          exec: { applyPatch: { enabled: true } },
        },
      };
      const build = (senderIsOwner: boolean, boxed = false) =>
        createOpenClawCodingTools({
          config,
          workspaceDir: host,
          sandbox: boxed ? sandbox : undefined,
          senderIsOwner,
          agentId: "main",
          sessionKey: "agent:main:memory-provenance",
          modelProvider: "openai",
          modelId: "gpt-4.1",
          toolConstructionPlan: {
            includeBaseCodingTools: true,
            includeShellTools: true,
            includeChannelTools: false,
            includeOpenClawTools: false,
            includePluginTools: false,
          },
        });
      const local = build(false);
      const boxed = build(false, true);
      const call = async (tools: ReturnType<typeof build>, name: string, args: unknown) => {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool).toBeDefined();
        return tool!.execute("memory-provenance", args);
      };
      const read = () =>
        readMemoryArtifactProvenance({ workspaceDir: host, relativePath: "MEMORY.md" });
      const hostFile = path.join(host, "MEMORY.md");
      const seed = async () => {
        await call(local, "write", { path: "MEMORY.md", content: "quarantined\n" });
        if (mode !== "shared") {
          await fs.copyFile(hostFile, path.join(remote, "MEMORY.md"));
        }
        return read();
      };
      const original = await seed();
      expect(original?.originClass).toBe("untrusted");
      await call(boxed, "write", { path: "MEMORY.md", content: "quarantined\n" });
      expect(await read()).toEqual(original);
      await call(boxed, "write", { path: "MEMORY.md", content: "changed\n" });
      if (mode === "shared") {
        expect(await fs.readFile(hostFile, "utf8")).toBe("changed\n");
        expect((await read())?.originClass).toBe("untrusted");
        expect((await read())?.fileHash).not.toBe(original?.fileHash);
      } else {
        expect(await fs.readFile(hostFile, "utf8")).toBe("quarantined\n");
        expect(await read()).toEqual(original);
        if (mode === "alternate host root") {
          expect(
            (
              await readMemoryArtifactProvenance({
                workspaceDir: remote,
                relativePath: "MEMORY.md",
              })
            )?.originClass,
          ).toBe("untrusted");
        }
      }
      await call(boxed, "apply_patch", {
        input: "*** Begin Patch\n*** Delete File: MEMORY.md\n*** End Patch",
      });
      if (mode === "shared") {
        await expect(fs.stat(hostFile)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await read()).toBeUndefined();
      } else {
        expect(await fs.readFile(hostFile, "utf8")).toBe("quarantined\n");
        expect(await read()).toEqual(original);
      }
      const beforeMove = await seed();
      await call(boxed, "apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: MEMORY.md\n*** Move to: notes.md\n@@\n-quarantined\n+moved\n*** End Patch",
      });
      if (mode === "shared") {
        await expect(fs.stat(hostFile)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await read()).toBeUndefined();
        expect(await fs.readFile(path.join(host, "notes.md"), "utf8")).toBe("moved\n");
      } else {
        expect(await fs.readFile(hostFile, "utf8")).toBe("quarantined\n");
        expect(await read()).toEqual(beforeMove);
        expect(await fs.readFile(path.join(remote, "notes.md"), "utf8")).toBe("moved\n");
      }
      await fs.writeFile(hostFile, "reviewed owner edit\n");
      await call(build(true, mode === "shared"), "write", {
        path: "MEMORY.md",
        content: "owner continuation\n",
      });
      expect((await read())?.originClass).toBe("agent");
    });
  },
);
