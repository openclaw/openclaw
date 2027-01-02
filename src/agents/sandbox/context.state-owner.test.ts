import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createTestCheckpoint } from "../entered-gate.test-support.js";
import { registerSandboxBackend } from "./backend.js";
import * as custody from "./context-custody.test-support.js";

const registry = vi.hoisted(() => ({
  readRegisteredSandboxRuntimeIds: vi.fn<() => Promise<string[]>>(),
  updateRegistry: vi.fn(),
  readSharedSandboxMounts: async () => [],
  readPrivateSandboxRoots: async () => [],
}));
const builtinFactories = vi.hoisted(() => ({ docker: vi.fn(), podman: vi.fn() }));
vi.mock("./docker-backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-backend.js")>()),
  createDockerSandboxBackend: builtinFactories.docker,
  createPodmanSandboxBackend: builtinFactories.podman,
}));
vi.mock("./registry.js", () => registry);
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));

const roots = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.clearAllMocks());

function prepareBuiltin(backend: "docker" | "podman") {
  builtinFactories[backend].mockResolvedValueOnce({
    id: backend,
    runtimeId: "synthetic-builtin",
    runtimeLabel: "Synthetic built-in",
    workdir: "/workspace",
    buildExecSpec: vi.fn(),
    runShellCommand: vi.fn(),
  });
}

it.each(["docker", "podman"] as const)(
  "does not await plugin runtime discovery for built-in %s setup",
  async (backend) => {
    const root = roots.make("sandbox-builtin-discovery-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      using _ = custody.acquireOwner(root);
      registry.readRegisteredSandboxRuntimeIds.mockImplementation(async () => {
        throw new Error("Built-in setup must not wait for plugin runtime discovery");
      });
      prepareBuiltin(backend);
      try {
        const context = await custody.prepareContext(
          custody.createConfig({ backend }),
          "agent:main:subagent:builtin",
          path.join(root, "workspace"),
        );
        expect(context?.backendId).toBe(backend);
        expect(registry.readRegisteredSandboxRuntimeIds).not.toHaveBeenCalled();
      } finally {
        registry.readRegisteredSandboxRuntimeIds.mockReset();
      }
    });
  },
);

it.each(["docker", "podman"] as const)(
  "keeps the implicit shared %s account when the mount moves",
  async (backend) => {
    using discovery = vi
      .spyOn(await import("./shared-workspace-transition.js"), "findSharedParent")
      .mockResolvedValue(undefined);
    const root = roots.make("sandbox-shared-account-");
    const workspaceRoot = path.join(root, "sandboxes");
    fs.mkdirSync(workspaceRoot);
    const stat = fs.promises.stat.bind(fs.promises);
    using ownership = vi.spyOn(fs.promises, "stat").mockImplementation(async (dir, options) => {
      const info = await stat(dir, options);
      if (dir === workspaceRoot && info && typeof info.uid === "number") {
        Object.assign(info, { uid: 1000, gid: 27 });
      }
      return info;
    });
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      using _ = custody.acquireOwner(root);
      for (const user of [undefined, "2000:2001"]) {
        prepareBuiltin(backend);
        const context = await custody.prepareContext(
          custody.createConfig(
            { backend, scope: "shared", workspaceAccess: "none", workspaceRoot, docker: { user } },
            { agents: { defaults: { skipBootstrap: true } } },
          ),
          "agent:main:main",
          path.join(root, "agent"),
        );
        try {
          expect(path.dirname(context?.workspaceDir ?? "")).toBe(workspaceRoot);
          expect(context?.docker.user).toBe(user ?? "1000:27");
        } finally {
          context?.[Symbol.dispose]?.();
        }
      }
      expect(ownership).toHaveBeenCalledWith(workspaceRoot);
      expect(discovery.mock.calls[0]?.[0]).toBe(backend);
    });
  },
);

it("uses worker-observed custody without lock polling and refuses a successor owner", async () => {
  const root = roots.make("sandbox-owner-assertion-");
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    const owner = custody.acquireOwner(root);
    let assertCurrent: (() => void) | undefined;
    const restore = registerSandboxBackend("owner-assertion", async (params) => {
      assertCurrent = params.assertRuntimeCurrent;
      return {
        id: "owner-assertion",
        runtimeId: "synthetic-owner-assertion",
        runtimeLabel: "Synthetic owner assertion",
        workdir: "/workspace",
        buildExecSpec: vi.fn(),
        runShellCommand: vi.fn(),
      };
    });
    let successor: ReturnType<typeof custody.acquireOwner> | undefined;
    try {
      registry.readRegisteredSandboxRuntimeIds.mockResolvedValueOnce([]);
      await custody.prepareContext(
        custody.createConfig({ backend: "owner-assertion" }),
        "agent:main:subagent:owner-assertion",
        path.join(root, "workspace"),
      );
      expect(assertCurrent).toBeDefined();
      const stat = vi.spyOn(fs, "lstatSync");
      const realpath = vi.spyOn(fs.realpathSync, "native");
      try {
        assertCurrent!();
        expect(stat.mock.calls.filter(([pathname]) => pathname === owner.path)).toHaveLength(0);
        expect(
          realpath.mock.calls.filter(
            ([pathname]) => pathname === path.join(root, "state", "openclaw.sqlite"),
          ),
        ).toHaveLength(1);
      } finally {
        stat.mockRestore();
        realpath.mockRestore();
      }
      const captured = captureGatewayStateOwner(path.join(root, "state", "openclaw.sqlite"))!;
      fs.unlinkSync(owner.path);
      await expect(captured.prepareAccess()).rejects.toThrow();
      expect(assertCurrent).toThrow();
      owner.release();
      successor = custody.acquireOwner(root);
      expect(assertCurrent).toThrow();
      expect(() => successor?.assertCurrent()).not.toThrow();
    } finally {
      successor?.release();
      owner.release();
      restore();
    }
  });
});

it("rejects released hosted custody before ordinary sandbox backend provisioning", async () => {
  const root = roots.make("sandbox-owner-lifetime-");
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    const owner = custody.acquireOwner(root);
    const entered = createTestCheckpoint();
    const resume = createDeferred();
    registry.readRegisteredSandboxRuntimeIds.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return [];
    });
    const backend = vi.fn(async () => ({
      id: "owner-lifetime",
      runtimeId: "synthetic-owner-lifetime",
      runtimeLabel: "Synthetic owner lifetime",
      workdir: "/workspace",
      buildExecSpec: vi.fn(),
      runShellCommand: vi.fn(),
    }));
    const restore = registerSandboxBackend("owner-lifetime", backend);
    const config: OpenClawConfig = custody.createConfig(
      { backend: "owner-lifetime" },
      { agents: { defaults: { skipBootstrap: true } } },
    );
    const sessionKey = "agent:main:subagent:owner-lifetime";
    const preparation = custody.prepareContext(config, sessionKey, path.join(root, "workspace"));
    try {
      await entered.waitBefore(preparation, "Preparation skipped registry lookup");
      owner.release();
      resume.resolve();
      const result = await preparation.catch((error: unknown) => error);
      expect(backend).not.toHaveBeenCalled();
      expect(registry.updateRegistry).not.toHaveBeenCalled();
      expect(result).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
    } finally {
      resume.resolve();
      await preparation.catch(() => {});
      owner.release();
      restore();
    }
  });
});
