import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import * as workspaceRuntime from "openclaw/plugin-sdk/agent-workspace-runtime";
import {
  admitAgentWorkspaceMemoryResource,
  declareAgentWorkspaceAccess,
  listAgentWorkspaceMemoryResourceIds,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OpenShellSandboxBackend } from "./backend.types.js";
import { resolveOpenShellPluginConfig } from "./config.js";
import {
  cliMocks,
  sandboxMocks,
  createOpenShellSandboxBackendFactory,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import { createOpenShellTestWorkspace } from "./openshell-fs.test-support.js";
import {
  createOpenShellBackendSandboxConfig,
  trustedOpenShellRuntimeOutput,
} from "./openshell.test-support.js";
import { createWorkerFixture } from "./worker.test-support.js";

beforeAll(installOpenShellBackendMocks);
afterAll(uninstallOpenShellBackendMocks);
beforeEach(() => {
  resetOpenShellBackendMocks();
  cliMocks.runOpenShellCli.mockResolvedValue({
    code: 0,
    stdout: trustedOpenShellRuntimeOutput(),
    stderr: "",
  });
});
afterEach(() => {
  sandboxMocks.remoteRoot = "";
  sandboxMocks.remoteAgentRoot = "";
});

it("publishes the exact single-file bytes handed to the provenance owner", () =>
  withStateDirEnv("openshell-single-copy-", async () => {
    const workspace = await createOpenShellTestWorkspace("single-file-copy");
    const localPath = path.join(workspace.dir, "MEMORY.md");
    const remotePath = "/sandbox/MEMORY.md";
    const nodeId = "d".repeat(64);
    await fs.writeFile(localPath, "reviewed bytes");
    sandboxMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => ({
      code: 0,
      stdout: Buffer.from(
        remoteCommand.includes("node identity --json")
          ? JSON.stringify({ deviceId: nodeId })
          : remoteCommand.includes("os.path.realpath(current, strict=True)")
            ? "/sandbox"
            : remoteCommand.includes("ls -A")
              ? "1\n"
              : "",
      ),
      stderr: Buffer.alloc(0),
    }));
    let uploaded: Buffer | undefined;
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
      if (args[1] === "upload") {
        await fs.writeFile(localPath, "concurrent replacement");
        uploaded = await fs.readFile(args[4]);
      }
      return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
    });
    const copy = vi
      .spyOn(workspaceRuntime, "withAgentWorkspaceMemoryCopy")
      .mockImplementation(async ({ copies, publish }) => {
        expect(copies).toHaveLength(1);
        const content = expectDefined(copies[0], "single-file memory copy").content;
        expect(Buffer.from(content).toString()).toBe("reviewed bytes");
        await publish();
        expect(uploaded).toEqual(Buffer.from(content));
      });
    try {
      const factory = createOpenShellSandboxBackendFactory({
        config: {
          plugins: {
            entries: {
              "file-transfer": {
                config: { workspaces: { main: { nodeId, remoteRoot: "/sandbox" } } },
              },
            },
          },
        },
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "mirror",
          worker: createWorkerFixture(),
        }),
      });
      const backend = (await factory({
        sessionKey: "agent:main:single-file-copy",
        scopeKey: "agent:main",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
        cfg: createOpenShellBackendSandboxConfig(),
      })) as OpenShellSandboxBackend;
      const sandbox = createSandboxTestContext({
        overrides: {
          backendId: "openshell",
          workspaceDir: workspace.dir,
          agentWorkspaceDir: workspace.dir,
          containerWorkdir: backend.workdir,
          backend,
        },
      });
      await backend.createFsBridge!({ sandbox }).writeFile({
        filePath: remotePath,
        data: "reviewed bytes",
      });
      expect(copy).toHaveBeenCalledOnce();
      expect(await fs.readFile(localPath, "utf8")).toBe("concurrent replacement");
    } finally {
      vi.restoreAllMocks();
      await workspace.cleanup();
    }
  }));

it("identifies current and retained canonical workspaces on the selected node", () =>
  withStateDirEnv("openshell-memory-resource-", async () => {
    const workspace = await createOpenShellTestWorkspace("memory-resource");
    const nodeId = "a".repeat(64);
    let returnedId = nodeId;
    let code = 0;
    const configuredWorkspace = { nodeId, remoteRoot: "/agent/canonical" };
    const workspaces: Record<string, typeof configuredWorkspace> = { main: configuredWorkspace };
    const canonicalRoots = new Map<string, string>();
    const retainedRoots: string[] = [];
    const unavailableRoots = new Set<string>();
    const run = sandboxMocks.runSshSandboxCommand.getMockImplementation()!;
    sandboxMocks.runSshSandboxCommand.mockImplementation(async (params) =>
      params.remoteCommand.includes("node identity --json")
        ? {
            code,
            stdout: Buffer.from(JSON.stringify({ deviceId: returnedId })),
            stderr: Buffer.alloc(0),
          }
        : params.remoteCommand.includes("os.path.realpath(current, strict=True)")
          ? {
              code: [...unavailableRoots].some((root) => params.remoteCommand.includes(root))
                ? 1
                : 0,
              stdout: Buffer.from(
                (() => {
                  const root = [
                    ...Object.values(workspaces).map((entry) => entry.remoteRoot),
                    ...retainedRoots,
                  ]
                    .toSorted((a, b) => b.length - a.length)
                    .find((candidateRoot) => params.remoteCommand.includes(candidateRoot))!;
                  return canonicalRoots.get(root) ?? root;
                })(),
              ),
              stderr: Buffer.alloc(0),
            }
          : params.remoteCommand.includes("ls -A")
            ? { code: 0, stdout: Buffer.from("1\n"), stderr: Buffer.alloc(0) }
            : run(params),
    );
    try {
      const fileTransfer = { enabled: true, config: { workspaces } };
      const factory = createOpenShellSandboxBackendFactory({
        config: {
          plugins: {
            entries: {
              "file-transfer": fileTransfer,
            },
          },
        },
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "remote",
          worker: createWorkerFixture(),
        }),
      });
      const backend = (await factory({
        sessionKey: "agent:main:memory-resource",
        scopeKey: "agent:main",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
        cfg: createOpenShellBackendSandboxConfig(),
      })) as OpenShellSandboxBackend;
      const resolve = backend.resolveMemoryResource!;
      const callsBefore = sandboxMocks.runSshSandboxCommand.mock.calls.length;
      expect(await resolve("/agent/canonical/src/main.ts")).toBeUndefined();
      expect(sandboxMocks.runSshSandboxCommand.mock.calls.length).toBe(callsBefore);
      workspaces.foreign = { nodeId: "c".repeat(64), remoteRoot: "/agent/foreign" };
      expect(await resolve("/sandbox/MEMORY.md")).toBeUndefined();
      expect(
        sandboxMocks.runSshSandboxCommand.mock.calls.some(
          ([params]) =>
            params.remoteCommand.includes("os.path.realpath(current, strict=True)") &&
            params.remoteCommand.includes("/agent/foreign"),
        ),
      ).toBe(false);
      delete workspaces.foreign;
      expect(await resolve("/agent/canonical/MEMORY.md")).toEqual({
        version: 1,
        id: JSON.stringify(["node", nodeId, "/agent/canonical"]),
        relativePath: "MEMORY.md",
      });
      canonicalRoots.set("/agent/canonical", "/physical/canonical");
      configuredWorkspace.remoteRoot = "/physical/canonical";
      expect(await resolve("/physical/canonical/MEMORY.md")).toEqual({
        version: 1,
        id: JSON.stringify(["node", nodeId, "/physical/canonical"]),
        relativePath: "MEMORY.md",
      });
      configuredWorkspace.remoteRoot = "/agent/canonical";
      await expect(resolve("/physical/canonical/MEMORY.md")).rejects.toThrow(
        "must use its resolved root",
      );
      expect(await resolve("/agent/canonical/MEMORY.md")).toBeUndefined();
      canonicalRoots.clear();
      configuredWorkspace.remoteRoot = "/alias/canonical";
      canonicalRoots.set(configuredWorkspace.remoteRoot, "/agent/canonical");
      await expect(resolve("/agent/canonical/MEMORY.md")).rejects.toThrow(
        "must use its resolved root",
      );
      canonicalRoots.clear();
      configuredWorkspace.remoteRoot = "/agent/canonical/memory/nested";
      expect(await resolve("/agent/canonical/memory/nested/MEMORY.md")).toEqual({
        version: 1,
        id: JSON.stringify(["node", nodeId, configuredWorkspace.remoteRoot]),
        relativePath: "MEMORY.md",
      });
      workspaces.other = { nodeId, remoteRoot: "/agent/canonical" };
      await expect(resolve("/agent/canonical/memory/nested/MEMORY.md")).rejects.toThrow(
        "overlaps multiple canonical workspaces",
      );
      delete workspaces.other;
      configuredWorkspace.remoteRoot = "/agent/canonical";
      const formerRoot = "/agent/former";
      const formerId = JSON.stringify(["node", nodeId, formerRoot]);
      retainedRoots.push(formerRoot);
      declareAgentWorkspaceAccess(path.join(workspace.dir, "former"), { version: 1, id: formerId });
      await admitAgentWorkspaceMemoryResource(formerId);
      expect(await listAgentWorkspaceMemoryResourceIds()).toContain(formerId);
      expect(await resolve(`${formerRoot}/MEMORY.md`)).toEqual({
        version: 1,
        id: formerId,
        relativePath: "MEMORY.md",
      });
      fileTransfer.enabled = false;
      expect(await resolve("/agent/canonical/MEMORY.md")).toBeUndefined();
      expect(await resolve(`${formerRoot}/MEMORY.md`)).toEqual({
        version: 1,
        id: formerId,
        relativePath: "MEMORY.md",
      });
      fileTransfer.enabled = true;
      unavailableRoots.add(formerRoot);
      await expect(resolve(`${formerRoot}/MEMORY.md`)).rejects.toThrow("Could not resolve");
      unavailableRoots.clear();
      returnedId = "b".repeat(64);
      expect(await resolve("/agent/canonical/MEMORY.md")).toBeUndefined();
      expect(await resolve(`${formerRoot}/MEMORY.md`)).toBeUndefined();
      code = 1;
      await expect(resolve("/agent/canonical/MEMORY.md")).rejects.toThrow("Could not identify");
    } finally {
      await workspace.cleanup();
    }
  }));

it.skipIf(process.platform !== "linux")(
  "resolves planned canonical roots through existing ancestors without accepting aliases",
  () =>
    withStateDirEnv("openshell-planned-memory-resource-", async () => {
      const workspace = await createOpenShellTestWorkspace("planned-memory-resource");
      const nodeId = "a".repeat(64);
      const physicalRoot = await fs.realpath(workspace.dir);
      const remoteRoot = path.join(physicalRoot, "missing", "canonical");
      const configuredWorkspace = { nodeId, remoteRoot };
      const run = sandboxMocks.runSshSandboxCommand.getMockImplementation()!;
      sandboxMocks.runSshSandboxCommand.mockImplementation(async (params) =>
        params.remoteCommand.includes("node identity --json")
          ? {
              code: 0,
              stdout: Buffer.from(JSON.stringify({ deviceId: nodeId })),
              stderr: Buffer.alloc(0),
            }
          : params.remoteCommand.includes("ls -A")
            ? { code: 0, stdout: Buffer.from("1\n"), stderr: Buffer.alloc(0) }
            : run(params),
      );
      try {
        const factory = createOpenShellSandboxBackendFactory({
          config: {
            plugins: {
              entries: {
                "file-transfer": { config: { workspaces: { main: configuredWorkspace } } },
              },
            },
          },
          pluginConfig: resolveOpenShellPluginConfig({
            mode: "remote",
            worker: createWorkerFixture(),
          }),
        });
        const backend = (await factory({
          sessionKey: "agent:main:planned-memory-resource",
          scopeKey: "agent:main",
          workspaceDir: workspace.dir,
          agentWorkspaceDir: workspace.dir,
          cfg: createOpenShellBackendSandboxConfig(),
        })) as OpenShellSandboxBackend;
        expect(await backend.resolveMemoryResource!(path.join(remoteRoot, "MEMORY.md"))).toEqual({
          version: 1,
          id: JSON.stringify(["node", nodeId, remoteRoot]),
          relativePath: "MEMORY.md",
        });
        const alias = path.join(physicalRoot, "alias");
        await fs.symlink(physicalRoot, alias, "dir");
        configuredWorkspace.remoteRoot = path.join(alias, "missing", "canonical");
        await expect(
          backend.resolveMemoryResource!(path.join(remoteRoot, "MEMORY.md")),
        ).rejects.toThrow("must use its resolved root");
        const regularFile = path.join(physicalRoot, "regular-file");
        await fs.writeFile(regularFile, "not a workspace");
        configuredWorkspace.remoteRoot = regularFile;
        await expect(
          backend.resolveMemoryResource!(path.join(regularFile, "MEMORY.md")),
        ).rejects.toThrow("Could not resolve");
        const inaccessible = path.join(physicalRoot, "inaccessible");
        await fs.mkdir(path.join(inaccessible, "child"), { recursive: true });
        configuredWorkspace.remoteRoot = path.join(inaccessible, "child");
        if (process.getuid?.() !== 0) {
          await fs.chmod(inaccessible, 0);
          try {
            await expect(
              backend.resolveMemoryResource!(
                path.join(configuredWorkspace.remoteRoot, "MEMORY.md"),
              ),
            ).rejects.toThrow("Could not resolve");
            configuredWorkspace.remoteRoot = inaccessible;
            await expect(
              backend.resolveMemoryResource!(path.join(inaccessible, "MEMORY.md")),
            ).rejects.toThrow("Could not resolve");
          } finally {
            await fs.chmod(inaccessible, 0o700);
          }
        }
      } finally {
        await workspace.cleanup();
      }
    }),
);
