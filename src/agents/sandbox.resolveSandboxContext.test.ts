import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { pinRuntimePaths } from "../config/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { AgentSandboxConfig } from "../config/types.agents-shared.js";
import * as processOwners from "../infra/state-lease-process-owner.js";
import { createWarnLogCapture } from "../logging/test-helpers/warn-log-capture.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { registerSandboxBackend, type SandboxBackendHandle } from "./sandbox/backend.js";
import { resolveSandboxConfigForAgent } from "./sandbox/config.js";
import { isSandboxContainerInUse } from "./sandbox/container-usage.js";
import { createConfig as createCustodyConfig } from "./sandbox/context-custody.test-support.js";
import { ensureSandboxWorkspaceForSession, resolveSandboxContext } from "./sandbox/context.js";
import * as sandboxDocker from "./sandbox/docker.js";
import { hashTextSha256 } from "./sandbox/hash.js";
import { isSandboxProvisioningError } from "./sandbox/provisioning-error.js";
import { resolvePreparedSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import { ensureSandboxWorkspaceLayout } from "./sandbox/workspace-layout.js";
import { resolveWorkspaceMounts } from "./sandbox/workspace-mounts.js";

const readRegisteredSandboxRuntimeIdsMock = vi.hoisted(() => vi.fn(async () => [] as string[]));
const syncSkillsToWorkspaceMock = vi.hoisted(() =>
  vi.fn<typeof import("../skills/loading/workspace-skill-sync.runtime.js").syncWorkspaceSkills>(
    async () => [],
  ),
);
const ensureSandboxBrowserMock = vi.hoisted(() =>
  vi.fn<typeof import("./sandbox/browser.js").ensureSandboxBrowser>(async () => null),
);
const resolveNodeExecEligibilityMock = vi.hoisted(() => vi.fn(() => ({ canExec: false })));
const browserControlAuthMock = vi.hoisted(() => ({
  ensureBrowserControlAuth: vi.fn(async () => ({ auth: { token: "test-browser-token" } })),
  resolveBrowserControlAuth: vi.fn(() => ({ token: "test-browser-token" })),
}));
const browserProfilesMock = vi.hoisted(() => ({
  DEFAULT_BROWSER_EVALUATE_ENABLED: true,
  resolveBrowserConfig: vi.fn(() => ({
    evaluateEnabled: true,
    ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
  })),
}));
// mock-isolation: Keep persistent registry state outside context provisioning tests.
vi.mock("./sandbox/registry.js", () => ({
  readRegisteredSandboxRuntimeIds: readRegisteredSandboxRuntimeIdsMock,
  updateRegistry: vi.fn(),
}));

vi.mock("./sandbox/browser.js", () => ({
  ensureSandboxBrowser: ensureSandboxBrowserMock,
}));

vi.mock("../plugin-sdk/browser-control-auth.js", () => browserControlAuthMock);

vi.mock("../plugin-sdk/browser-profiles.js", () => browserProfilesMock);

// mock-isolation: Sandbox provisioning tests must not read the host approval store for skill eligibility.
vi.mock("./exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: resolveNodeExecEligibilityMock,
}));

vi.mock("../skills/runtime/remote.js", () => ({
  getRemoteSkillEligibility: vi.fn(() => ({ note: "test-remote" })),
}));

vi.mock("../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: syncSkillsToWorkspaceMock,
}));

function createBackend(
  params: Pick<SandboxBackendHandle, "id" | "runtimeId" | "runtimeLabel"> &
    Partial<SandboxBackendHandle>,
): SandboxBackendHandle {
  return {
    workdir: "/workspace",
    buildExecSpec: async () => ({
      argv: [params.id, "exec"],
      env: process.env,
      stdinMode: "pipe-closed",
    }),
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
    ...params,
  };
}

function sandboxConfig(backend: string, overrides: AgentSandboxConfig = {}): OpenClawConfig {
  return createCustodyConfig({ backend, scope: "session", ...overrides });
}

function workspaceConfig(sandbox: AgentSandboxConfig): OpenClawConfig {
  return { agents: { defaults: { sandbox } } };
}

async function requiredSession(workspaceDir: string) {
  const sessionKey = "agent:main:guest";
  const storePath = path.join(workspaceDir, "agents", "main", "sessions", "sessions.json");
  await replaceSessionEntry(
    { sessionKey, storePath },
    {
      sessionId: "guest-session",
      updatedAt: 1,
      sandbox: "required",
      createdActor: { type: "human", source: "unknown", id: "guest-principal" },
    },
  );
  return { sessionKey, storePath };
}

function requiredConfig(storePath: string, backend: string, scope: "shared" | "session") {
  const config = sandboxConfig(backend, { mode: "off", scope, workspaceAccess: "rw" });
  return {
    ...config,
    session: { store: storePath },
    agents: { ...config.agents, entries: { main: {} } },
  };
}

function workspaceRequest(
  config: OpenClawConfig,
  workspaceDir = "/tmp/openclaw-test",
  sessionKey = "agent:main:main",
) {
  return { config, workspaceDir, sessionKey };
}

function backendFixture(...args: Parameters<typeof registerSandboxBackend>) {
  return { [Symbol.dispose]: registerSandboxBackend(...args) };
}

let sandboxFixtureRoot = "";
let sandboxFixtureCount = 0;

async function createSandboxFixtureDir(prefix: string): Promise<string> {
  const dir = path.join(sandboxFixtureRoot, `${prefix}-${sandboxFixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

beforeAll(async () => {
  // openclaw-temp-dir: allow canonical suite root is drained before removal
  sandboxFixtureRoot = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "openclaw-sandbox-context-"),
  );
});

afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync(sandboxFixtureRoot);
  await fs.rm(sandboxFixtureRoot, { recursive: true, force: true });
});

describe("resolveSandboxContext", () => {
  it.each(["rw", "none"] as const)(
    "protects initially absent skill roots in a %s workspace",
    async (workspaceAccess) => {
      const workspaceDir = await createSandboxFixtureDir("absent-skills");
      const config = sandboxConfig("docker", {
        workspaceAccess,
        workspaceRoot: path.join(workspaceDir, "sandboxes"),
      });
      const workspace = await ensureSandboxWorkspaceForSession({
        config,
        sessionKey: "agent:main:absent-skills",
        workspaceDir,
      });
      if (!workspace) {
        throw new Error("expected sandbox workspace resolution");
      }
      expect(workspace.workspaceAccess).toBe(workspaceAccess);
      const mounts = resolveWorkspaceMounts({
        ...workspace,
        workspaceAccess,
        agentWorkspaceDir: workspaceDir,
        workdir: "/workspace",
      }).filter((mount) => mount.source === "protectedSkill");
      expect(mounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ containerPath: "/workspace/skills", readOnly: true }),
          expect.objectContaining({ containerPath: "/workspace/.agents/skills", readOnly: true }),
        ]),
      );
      expect(mounts).toHaveLength(workspaceAccess === "rw" ? 3 : 2);
    },
  );

  it.each([
    ["docker", undefined, undefined],
    ["docker", "openclaw-sandbox:trixie-slim", undefined],
    ["docker", "openclaw-sandbox-common:trixie-slim", undefined],
    ["docker", "openclaw-sandbox-common:trixie-slim", "custom-sandbox:task"],
    ["docker", "custom-sandbox:task", "openclaw-sandbox:trixie-slim"],
    ["docker", "openclaw-sandbox:trixie-slim", "custom-sandbox:task"],
    ["podman", "openclaw-sandbox:trixie-slim", undefined],
    ["podman", undefined, "openclaw-sandbox:trixie-slim"],
    ["podman", "custom-sandbox:task", "openclaw-sandbox-common:trixie-slim"],
    ["podman", "openclaw-sandbox-common:custom", undefined],
    ["podman", "custom-sandbox:task", undefined],
  ] as const)(
    "qualifies helpers on the effective %s image (global=%s, agent=%s)",
    async (backend, globalImage, agentImage) => {
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("image-policy");
      const config = sandboxConfig(backend, {
        workspaceRoot: path.join(workspaceDir, "sandboxes"),
        docker: globalImage ? { image: globalImage } : {},
      });
      config.agents!.entries = {
        main: { sandbox: agentImage ? { docker: { image: agentImage } } : {} },
      };
      using _ = backendFixture(backend, async () =>
        createBackend({ id: backend, runtimeId: "image-policy", runtimeLabel: "Image policy" }),
      );
      const context = await resolveSandboxContext({
        config,
        sessionKey: "agent:main:image-policy",
        workspaceDir,
      });
      try {
        expect(context?.backendId).toBe(backend);
        expect(context?.docker.image).toBe(
          agentImage ?? globalImage ?? "openclaw-sandbox:trixie-slim",
        );
        expect(syncSkillsToWorkspaceMock).toHaveBeenCalled();
        for (const [options] of syncSkillsToWorkspaceMock.mock.calls) {
          expect(options.sandboxRuntime).toMatchObject({
            contextKey: expect.stringMatching(/^[a-f0-9]{64}$/u),
            guestSkillsDir: expect.stringMatching(/\/skills$/u),
          });
        }
      } finally {
        context?.[Symbol.dispose]?.();
      }
    },
  );

  it.each(["docker", "podman"])(
    "qualifies %s helpers on the protected mount for read-only /agent",
    async (backend) => {
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("protected-skills");
      const config = sandboxConfig(backend, {
        workspaceRoot: path.join(workspaceDir, "sandboxes"),
        workspaceAccess: "ro",
        docker: { workdir: "/agent" },
      });
      using _ = backendFixture(backend, async () =>
        createBackend({
          id: backend,
          runtimeId: "protected-skills",
          runtimeLabel: "Protected skills",
        }),
      );
      const context = await resolveSandboxContext({
        config,
        sessionKey: "agent:main:protected-skills",
        workspaceDir,
      });
      try {
        expect(context?.backendId).toBe(backend);
        expect(syncSkillsToWorkspaceMock).toHaveBeenCalled();
        for (const [options] of syncSkillsToWorkspaceMock.mock.calls) {
          expect(options.sandboxRuntime?.guestSkillsDir).toBe("/openclaw/skills");
        }
      } finally {
        context?.[Symbol.dispose]?.();
      }
    },
  );

  it.each([
    { configured: undefined, expected: ["/opt/global/bin"] },
    { configured: [" /opt/agent/bin ", "/opt/agent/bin"], expected: ["/opt/agent/bin"] },
    { configured: [], expected: [] },
  ])(
    "applies agent exec PATH settings to helper qualification ($configured)",
    async ({ configured, expected }) => {
      const workspaceDir = await createSandboxFixtureDir("skill-path");
      const backend = createBackend({ id: "docker", runtimeId: "paths", runtimeLabel: "Paths" });
      using _ = backendFixture("docker", async () => backend);
      const config = sandboxConfig("docker", {
        workspaceRoot: path.join(workspaceDir, "sandboxes"),
      });
      config.tools = { exec: { pathPrepend: ["/opt/global/bin"] } };
      config.agents!.entries = { main: { tools: { exec: { pathPrepend: configured } } } };
      syncSkillsToWorkspaceMock.mockClear().mockImplementationOnce(async ({ sandboxRuntime }) => {
        sandboxRuntime?.onSelection("qualify");
        return [];
      });
      const context = await resolveSandboxContext(workspaceRequest(config, workspaceDir));
      try {
        expect(syncSkillsToWorkspaceMock).toHaveBeenCalledTimes(2);
        const runtime = syncSkillsToWorkspaceMock.mock.calls[1]![0].sandboxRuntime;
        expect(runtime?.backend).toBe(context?.backend);
        expect(runtime?.pathPrepend?.filter((dir) => dir.startsWith("/opt/"))).toEqual(expected);
      } finally {
        context?.[Symbol.dispose]?.();
      }
    },
  );

  it("rechecks managed SSH skills on the selected target before advertising them", async () => {
    const workspaceDir = await createSandboxFixtureDir("ssh-skills");
    const backend = createBackend({ id: "ssh", runtimeId: "remote", runtimeLabel: "SSH" });
    let scope = "";
    using _ = backendFixture("ssh", async ({ scopeKey }) => {
      scope = scopeKey;
      return backend;
    });
    const contexts: string[] = [];
    for (const [target, workspaceRoot, bin] of [
      ["a.example", "/remote", "/opt/node-a"],
      ["a.example", "/remote", "/opt/node-b"],
      ["b.example", "/remote", "/opt/node-b"],
      ["a.example", "/other", "/opt/node-b"],
    ] as const) {
      const config = sandboxConfig("ssh", {
        workspaceRoot: path.join(workspaceDir, "sandboxes"),
        workspaceAccess: "rw",
        ssh: { target, workspaceRoot },
        docker: { env: { PATH: bin } },
      });
      syncSkillsToWorkspaceMock.mockClear().mockImplementationOnce(async ({ sandboxRuntime }) => {
        sandboxRuntime?.onSelection("qualify");
        return [];
      });
      const context = await resolveSandboxContext({
        config,
        sessionKey: "agent:main:ssh-skills",
        workspaceDir,
      });
      try {
        expect(syncSkillsToWorkspaceMock).toHaveBeenCalledTimes(2);
        const before = syncSkillsToWorkspaceMock.mock.calls[0]![0];
        const after = syncSkillsToWorkspaceMock.mock.calls[1]![0];
        expect(before.readOnlyTarget).toBe(false);
        expect(before.sandboxRuntime?.backend).toBeUndefined();
        expect(after.sandboxRuntime?.backend).toBe(context?.backend);
        expect(after.sandboxRuntime?.contextKey).toBe(before.sandboxRuntime?.contextKey);
        expect(isSandboxContainerInUse(scope)).toBe(true);
        contexts.push(after.sandboxRuntime!.contextKey);
      } finally {
        context?.[Symbol.dispose]?.();
      }
      expect(isSandboxContainerInUse(scope)).toBe(false);
    }
    expect(contexts[0]).toBe(contexts[1]);
    expect(new Set(contexts).size).toBe(3);
  });

  it("bypasses the selected main session in global scope", async () => {
    const cfg: OpenClawConfig = {
      session: { scope: "global" },
      agents: {
        ownership: "explicit",
        defaults: {
          sandbox: { mode: "non-main", scope: "session" },
        },
        entries: { main: {}, other: {} },
      },
    };

    expect(
      await ensureSandboxWorkspaceForSession({
        config: cfg,
        agentId: "main",
        sessionKey: "global",
        workspaceDir: "/tmp/openclaw-test",
      }),
    ).toBeNull();
  }, 15_000);

  it("provisions and marks a required sandbox when the agent sandbox mode is off", async () => {
    const workspaceDir = await createSandboxFixtureDir("required-sandbox");
    const { sessionKey, storePath } = await requiredSession(workspaceDir);
    const backendFactory = vi.fn(async () =>
      createBackend({
        id: "required-backend",
        runtimeId: "required-runtime",
        runtimeLabel: "Required Runtime",
        buildExecSpec: async () => ({
          argv: ["required-backend", "exec"],
          env: {},
          stdinMode: "pipe-closed",
        }),
      }),
    );
    using _ = backendFixture("required-backend", backendFactory);
    const warnLogs = createWarnLogCapture("openclaw-required-sandbox-workspace");

    try {
      const sandbox = await resolveSandboxContext({
        config: requiredConfig(storePath, "required-backend", "shared"),
        sessionKey,
        workspaceDir,
      });

      expect(sandbox).toMatchObject({
        required: true,
        workspaceAccess: "ro",
      });
      expect(sandbox?.workspaceDir).not.toBe(workspaceDir);
      expect(await warnLogs.findText("workspaceAccess")).toMatch(/rw.*ro/i);
      expect(backendFactory).toHaveBeenCalledWith(
        expect.objectContaining({ cfg: expect.objectContaining({ scope: "agent" }) }),
      );
    } finally {
      warnLogs.cleanup();
    }
  }, 15_000);

  it("treats main session aliases as main in non-main mode", async () => {
    const cfg: OpenClawConfig = {
      session: { mainKey: "work" },
      agents: {
        defaults: {
          sandbox: { mode: "non-main", scope: "session" },
        },
        entries: { main: {} },
      },
    };

    for (const sessionKey of ["main", "agent:main:main"]) {
      expect(await resolveSandboxContext(workspaceRequest(cfg, undefined, sessionKey))).toBeNull();
    }
    for (const sessionKey of ["work", "agent:main:main"]) {
      expect(
        await ensureSandboxWorkspaceForSession(workspaceRequest(cfg, undefined, sessionKey)),
      ).toBeNull();
    }
  }, 15_000);

  it("resolves a registered non-docker backend", async () => {
    syncSkillsToWorkspaceMock.mockClear();
    resolveNodeExecEligibilityMock.mockClear();
    readRegisteredSandboxRuntimeIdsMock.mockResolvedValue(["registered-runtime"]);
    const backendFactory = vi.fn(async () =>
      createBackend({
        id: "test-backend",
        runtimeId: "test-runtime",
        runtimeLabel: "Test Runtime",
        workdir: "/runtime/workspace",
      }),
    );
    using _ = backendFixture("test-backend", {
      factory: backendFactory,
      resolveWorkdir: () => "/runtime/workspace",
    });
    try {
      const cfg = sandboxConfig("test-backend");
      const skillsSnapshot = {
        prompt: "skills",
        skills: [{ name: "alpha" }],
        version: 42,
      };

      const result = await resolveSandboxContext({
        config: cfg,
        execOverrides: { host: "node", node: "build-node", security: "allowlist" },
        sessionKey: "agent:worker:task",
        skillsSnapshot,
        workspaceDir: "/tmp/openclaw-test",
      });

      expect(result).toMatchObject({
        backendId: "test-backend",
        runtimeId: "test-runtime",
        containerName: "test-runtime",
        backend: { id: "test-backend" },
      });
      expect(backendFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          registeredRuntimeIds: ["registered-runtime"],
        }),
      );
      expect(resolveNodeExecEligibilityMock).toHaveBeenCalledWith(
        expect.objectContaining({
          execOverrides: { host: "node", node: "build-node", security: "allowlist" },
        }),
      );
      expect(syncSkillsToWorkspaceMock).toHaveBeenCalledWith(
        expect.objectContaining({ skillsSnapshot }),
      );

      const workspace = await ensureSandboxWorkspaceForSession({
        config: cfg,
        sessionKey: "agent:worker:task",
        workspaceDir: "/tmp/openclaw-test",
      });
      expect(workspace?.containerWorkdir).toBe("/runtime/workspace");
    } finally {
      readRegisteredSandboxRuntimeIdsMock.mockResolvedValue([]);
    }
  }, 15_000);

  it("passes one workspace-qualified scope key through backend and browser setup", async () => {
    ensureSandboxBrowserMock.mockClear();
    const scopeKeys: string[] = [];
    using _ = backendFixture("workspace-scope-backend", async (params) => {
      scopeKeys.push(params.scopeKey);
      return createBackend({
        id: "workspace-scope-backend",
        runtimeId: `runtime-${params.scopeKey}`,
        runtimeLabel: "Workspace Scope Runtime",
        workdir: "/workspace",
        capabilities: { browser: true },
      });
    });
    const cfg = sandboxConfig("workspace-scope-backend", {
      scope: "agent",
      browser: { enabled: true },
    });
    const firstWorkspace = await createSandboxFixtureDir("workspace-scope-a");
    const secondWorkspace = await createSandboxFixtureDir("workspace-scope-b");

    await resolveSandboxContext({
      config: cfg,
      sessionKey: "agent:poly:msteams:channel-1",
      workspaceDir: firstWorkspace,
    });
    await resolveSandboxContext({
      config: cfg,
      sessionKey: "agent:poly:msteams:channel-1",
      workspaceDir: secondWorkspace,
    });

    expect(scopeKeys).toHaveLength(2);
    expect(scopeKeys[0]).toMatch(/^agent:poly:workspace:[a-f0-9]{32}$/);
    expect(scopeKeys[1]).toMatch(/^agent:poly:workspace:[a-f0-9]{32}$/);
    expect(scopeKeys[0]).not.toBe(scopeKeys[1]);
    expect(ensureSandboxBrowserMock.mock.calls.map(([params]) => params.scopeKey)).toEqual(
      scopeKeys,
    );
    expect(ensureSandboxBrowserMock.mock.calls[0]?.[0].ssrfPolicy).toEqual({
      dangerouslyAllowPrivateNetwork: true,
    });
  }, 15_000);

  it("fails closed when a required sandbox cannot be provisioned with agent sandbox mode off", async () => {
    const workspaceDir = await createSandboxFixtureDir("required-sandbox-failure");
    const { sessionKey, storePath } = await requiredSession(workspaceDir);
    const backendFailure = new Error("Required sandbox backend unavailable");
    using _ = backendFixture("required-broken-backend", async () => {
      throw backendFailure;
    });

    await expect(
      resolveSandboxContext({
        config: requiredConfig(storePath, "required-broken-backend", "session"),
        sessionKey,
        workspaceDir,
      }),
    ).rejects.toMatchObject({
      code: "sandbox_provisioning",
      backendId: "required-broken-backend",
      message: "Required sandbox backend unavailable",
      cause: backendFailure,
    });
  }, 15_000);

  it("keeps filesystem bridge failures inside the provisioning boundary", async () => {
    const bridgeFailure = new Error("sandbox filesystem bridge failed");
    using _ = backendFixture("bridge-failure-backend", async () =>
      createBackend({
        id: "bridge-failure-backend",
        runtimeId: "bridge-failure-runtime",
        runtimeLabel: "Bridge Failure Runtime",
        workdir: "/workspace",
        createFsBridge: () => {
          throw bridgeFailure;
        },
      }),
    );
    const cfg = sandboxConfig("bridge-failure-backend");

    const error = await resolveSandboxContext({
      config: cfg,
      sessionKey: "agent:worker:bridge-failure",
      workspaceDir: await createSandboxFixtureDir("bridge-failure"),
    }).catch((caught: unknown) => caught);

    expect(isSandboxProvisioningError(error)).toBe(true);
    expect(error).toMatchObject({
      backendId: "bridge-failure-backend",
      message: "sandbox filesystem bridge failed",
      cause: bridgeFailure,
    });
  }, 15_000);

  it("uses Podman directly when the Podman backend is configured", async () => {
    const backendFactory = vi.fn(async () =>
      createBackend({
        id: "podman",
        runtimeId: "podman-runtime",
        runtimeLabel: "Podman Runtime",
        workdir: "/workspace",
      }),
    );
    using _ = backendFixture("podman", backendFactory);
    const cfg = sandboxConfig("podman");

    const result = await resolveSandboxContext({
      config: cfg,
      sessionKey: "agent:worker:podman",
      workspaceDir: "/tmp/openclaw-test",
    });

    expect(result?.backendId).toBe("podman");
    const workspaceStat = await fs.stat("/tmp/openclaw-test");
    const expectedUser =
      workspaceStat.uid === 0 || workspaceStat.gid === 0
        ? undefined
        : `${workspaceStat.uid}:${workspaceStat.gid}`;
    expect(backendFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: expect.objectContaining({
          backend: "podman",
          docker: expect.objectContaining({
            user: expectedUser,
          }),
        }),
      }),
    );
  }, 15_000);

  it("requests skill sync for read-only sandbox workspaces", async () => {
    syncSkillsToWorkspaceMock.mockClear();
    const bundledDir = await createSandboxFixtureDir("bundled");
    const workspaceDir = await createSandboxFixtureDir("workspace");
    const skillUsagePaths = [
      {
        readPath: path.join(bundledDir, "sandboxes", "skills", "demo", "SKILL.md"),
        skillFile: path.join(workspaceDir, "skills", "demo", "SKILL.md"),
        skillName: "demo",
        skillSource: "workspace" as const,
      },
    ];
    syncSkillsToWorkspaceMock.mockResolvedValueOnce(skillUsagePaths);

    const cfg = workspaceConfig({
      mode: "all",
      scope: "session",
      workspaceAccess: "ro",
      workspaceRoot: path.join(bundledDir, "sandboxes"),
    });

    const result = await ensureSandboxWorkspaceForSession({
      config: cfg,
      sessionKey: "agent:main:main",
      workspaceDir,
    });

    if (!result) {
      throw new Error("expected sandbox workspace resolution");
    }
    expect(result.backendId).toBe("docker");
    expect(typeof result.workspaceDir).toBe("string");
    const [syncOptions] = syncSkillsToWorkspaceMock.mock.calls[0] ?? [];
    expect(syncOptions).toMatchObject({
      sourceWorkspaceDir: workspaceDir,
      targetWorkspaceDir: result.workspaceDir,
      agentId: "main",
    });
    expect(syncOptions?.config).toBe(cfg);
    expect(syncOptions?.eligibility).toEqual({
      nodeSkills: { canExec: false },
      remote: { note: "test-remote" },
    });
    expect(result.skillUsagePaths).toEqual(skillUsagePaths);
  }, 15_000);

  it("uses the SSH backend remote workspace for sandbox workspace info", async () => {
    syncSkillsToWorkspaceMock.mockClear();
    const workspaceDir = await createSandboxFixtureDir("ssh-workspace");
    const cfg = workspaceConfig({
      mode: "all",
      backend: "ssh",
      scope: "session",
      workspaceAccess: "rw",
      ssh: { target: "ssh.example.test", workspaceRoot: "/remote/openclaw" },
    });

    const result = await ensureSandboxWorkspaceForSession({
      config: cfg,
      sessionKey: "agent:main:main",
      workspaceDir,
    });

    expect(result?.workspaceDir).toBe(workspaceDir);
    expect(result?.containerWorkdir).toMatch(
      /^\/remote\/openclaw\/openclaw-ssh-workspace-[a-f0-9]{32}\/workspace$/,
    );
    expect(result?.containerWorkdir).not.toBe("/workspace");
    expect(result?.skillsWorkspaceDir).toContain(
      path.join(".openclaw", "sandbox", "skills-workspaces"),
    );
  }, 15_000);

  function prepareTemporaryLayout(
    workspaceDir: string,
    dockerNamespace?: Parameters<typeof ensureSandboxWorkspaceLayout>[0]["dockerNamespace"],
    binds?: string[],
    readOnlyResourceMounts?: Parameters<
      typeof ensureSandboxWorkspaceLayout
    >[0]["readOnlyResourceMounts"],
  ) {
    const config = sandboxConfig("docker", {
      scope: "agent",
      workspaceAccess: "rw",
      docker: { workdir: "/job", binds },
    });
    const rawSessionKey = "agent:main:exec";
    const runtime = resolvePreparedSandboxRuntimeStatus({
      cfg: config,
      sessionKey: rawSessionKey,
      preparedSessionEntry: null,
    });
    return ensureSandboxWorkspaceLayout(
      {
        config,
        workspaceDir,
        dockerDaemonId: "local",
        dockerNamespace,
        readOnlyResourceMounts,
        deferRuntimeAdmission: true,
      },
      { rawSessionKey, runtime, cfg: resolveSandboxConfigForAgent(config, runtime.agentId) },
    );
  }

  it.each(["replaced workspace", "skipped skill overlay", "protected resource"])(
    "selects a protected source for a %s",
    async (scenario) => {
      const workspaceDir = await createSandboxFixtureDir("exec-workspace");
      const project = path.join(workspaceDir, "project");
      await fs.mkdir(path.join(project, ".agents", "skills"), { recursive: true });
      const skipped = scenario === "skipped skill overlay";
      const stateDir = skipped
        ? await createSandboxFixtureDir("exec-state")
        : path.join(workspaceDir, "state");
      const scratch = skipped
        ? await createSandboxFixtureDir("exec-temp")
        : path.join(workspaceDir, "tmp");
      const binds = [`${project}:/job:rw`];
      const resources = [];
      if (scenario === "protected resource") {
        resources.push({ hostPath: project, containerPath: "/openclaw/github" });
        binds.push(`${stateDir}:/openclaw/github:rw`);
      }
      if (skipped) {
        await fs.writeFile(path.join(workspaceDir, ".agents"), "file");
        binds.push(`${stateDir}:/job/.agents/skills:rw`);
      }
      await using lifetime = new AsyncDisposableStack();
      pinRuntimePaths({ ...process.env, OPENCLAW_STATE_DIR: scratch }, { stateDir, lifetime });
      try {
        syncSkillsToWorkspaceMock.mockClear();
        const layout = await prepareTemporaryLayout(workspaceDir, undefined, binds, resources);
        expect(layout.skillsWorkspaceDir).toContain(skipped ? scratch : stateDir);
        expect(syncSkillsToWorkspaceMock).not.toHaveBeenCalled();
        if (scenario === "replaced workspace") {
          await expect(prepareTemporaryLayout(workspaceDir)).rejects.toThrow("writable mount");
        }
      } finally {
        pinRuntimePaths();
      }
    },
    15_000,
  );

  it.each(["private alias", "translated alias", "read-only parent", "custom bind"])(
    "checks temporary paths on the Docker host (%s)",
    async (scenario) => {
      const alias = scenario === "private alias";
      const workspaceDir = await createSandboxFixtureDir("exec-workspace");
      const stateDir = alias
        ? path.join(workspaceDir, "state")
        : await createSandboxFixtureDir("exec-state");
      const scratch = await createSandboxFixtureDir("exec-temp");
      const dockerNamespace = [
        { type: "bind", source: "/srv/jobs", destination: workspaceDir, writable: true },
        {
          type: "bind",
          source: alias ? "/srv/jobs/tmp" : "/srv/tmp",
          destination: scratch,
          writable: true,
        },
      ];
      if (!alias) {
        dockerNamespace.push({
          type: "bind",
          source: scenario === "custom bind" ? "/srv/state" : "/srv/jobs/state",
          destination: stateDir,
          writable: true,
        });
      }
      const parent = path.join(stateDir, "sandbox");
      if (scenario === "read-only parent") {
        await fs.mkdir(parent, { mode: 0o555 });
        dockerNamespace.push({
          type: "bind",
          source: "/srv/jobs/state/sandbox",
          destination: parent,
          writable: false,
        });
      }
      await using lifetime = new AsyncDisposableStack();
      pinRuntimePaths({ ...process.env, OPENCLAW_STATE_DIR: scratch }, { stateDir, lifetime });
      try {
        syncSkillsToWorkspaceMock.mockClear();
        const prepare = prepareTemporaryLayout(
          workspaceDir,
          dockerNamespace,
          scenario === "custom bind" ? ["/srv/state:/extra:rw"] : undefined,
        );
        if (alias) {
          await expect(prepare).rejects.toThrow("writable mount");
        } else {
          const result = await prepare;
          expect(result.skillsWorkspaceDir).toContain(scratch);
          expect(result.temporarySkills?.mountPlan.binds).toContainEqual(
            expect.stringMatching(/^\/srv\/tmp\/.+:\/job\/\.openclaw\/sandbox-skills\/skills:ro,/u),
          );
          await expect(fs.stat(path.join(parent, "skills-workspaces"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        expect(syncSkillsToWorkspaceMock).not.toHaveBeenCalled();
      } finally {
        if (scenario === "read-only parent") {
          await fs.chmod(parent, 0o755);
        }
        pinRuntimePaths();
      }
    },
    15_000,
  );

  it
    .skipIf(process.platform === "win32" || process.getuid?.() === 0)
    .each(["creation", "lookup", "lock creation", "skill writes"])(
    "uses private skills when the operator directory denies %s",
    async (operation) => {
      const workspaceDir = await createSandboxFixtureDir("exec-workspace");
      const stateDir = await createSandboxFixtureDir("exec-state");
      const scratch = await createSandboxFixtureDir("exec-temp");
      const env = { ...process.env, OPENCLAW_STATE_DIR: scratch };
      let restricted = path.join(stateDir, "sandbox");
      await using lifetime = new AsyncDisposableStack();
      try {
        if (operation === "lock creation" || operation === "skill writes") {
          await using previous = new AsyncDisposableStack();
          pinRuntimePaths(env, { stateDir, lifetime: previous });
          const prepared = await prepareTemporaryLayout(workspaceDir);
          await prepared.temporarySkills!.sync();
          const root = prepared.skillsWorkspaceDir;
          restricted = operation === "skill writes" ? path.join(root, "skills") : root;
        } else {
          await fs.mkdir(restricted);
        }
        await fs.chmod(restricted, operation === "lookup" ? 0o444 : 0o555);
        pinRuntimePaths(env, { stateDir, lifetime });
        const layout = await prepareTemporaryLayout(workspaceDir);
        expect(layout.temporarySkills?.reusableSource).toBe("inaccessible");
        expect(layout.skillsWorkspaceDir).toContain(scratch);
        expect(layout.temporarySkills?.mountPlan.binds).toContainEqual(
          expect.stringContaining(
            `${layout.skillsWorkspaceDir}/skills:/job/.openclaw/sandbox-skills/skills:ro,`,
          ),
        );
        expect(await fs.readdir(restricted)).toEqual(
          operation === "lock creation" ? ["skills"] : [],
        );
        await expect(
          prepareTemporaryLayout(workspaceDir, undefined, [`${scratch}:/extra:rw`]),
        ).rejects.toThrow(
          /cannot protect the temporary sandbox skills.*--cwd.*retain session state.*--state-dir.*outside writable mounts/,
        );
      } finally {
        pinRuntimePaths();
        await fs.chmod(restricted, 0o755);
      }
    },
    15_000,
  );

  it("keeps a missing live source detectable across retries until Docker can rebind it", async () => {
    const workspaceDir = await createSandboxFixtureDir("exec-workspace");
    const stateDir = await createSandboxFixtureDir("exec-state");
    try {
      for (const run of ["first", "retry"]) {
        await using lifetime = new AsyncDisposableStack();
        pinRuntimePaths(
          { ...process.env, OPENCLAW_STATE_DIR: path.join(stateDir, run) },
          { stateDir, lifetime },
        );
        const layout = await prepareTemporaryLayout(workspaceDir);
        expect(layout.temporarySkills?.reusableSource).toBe("created");
        await lifetime.disposeAsync();
        await expect(fs.stat(path.join(layout.skillsWorkspaceDir, "skills"))).rejects.toMatchObject(
          {
            code: "ENOENT",
          },
        );
      }
    } finally {
      pinRuntimePaths();
    }
  });

  it("holds temporary skills through execution and releases the empty mount for retry", async () => {
    const containerName = "test-authoritative-name";
    using resolveName = vi
      .spyOn(sandboxDocker, "resolveSandboxContainerName")
      .mockReturnValue(containerName);
    const workspaceDir = await createSandboxFixtureDir("exec-workspace");
    const reusableSandboxStateDir = await createSandboxFixtureDir("exec-state");
    const prepare = () => prepareTemporaryLayout(workspaceDir);
    const first = new AsyncDisposableStack();
    await using next = new AsyncDisposableStack();
    const enter = (lifetime: AsyncDisposableStack, run: string) =>
      pinRuntimePaths(
        { ...process.env, OPENCLAW_STATE_DIR: path.join(reusableSandboxStateDir, run) },
        {
          stateDir: reusableSandboxStateDir,
          lifetime,
        },
      );
    enter(first, "first");
    try {
      syncSkillsToWorkspaceMock.mockClear().mockImplementationOnce(async ({ sandboxRuntime }) => {
        sandboxRuntime?.onSelection("qualify");
        return [];
      });
      const initial = await prepare();
      expect(resolveName).toHaveBeenCalledOnce();
      expect(initial.temporarySkills?.containerName).toBe(containerName);
      expect(initial.skillsWorkspaceDir).toContain(
        hashTextSha256(JSON.stringify(["local", containerName])).slice(0, 32),
      );
      expect(syncSkillsToWorkspaceMock).not.toHaveBeenCalled();
      await initial.temporarySkills!.sync();
      expect(syncSkillsToWorkspaceMock).toHaveBeenCalledOnce();
      const backend = createBackend({
        id: "docker",
        runtimeId: containerName,
        runtimeLabel: "Exec",
      });
      await initial.completeSkillRuntime!(backend);
      expect(syncSkillsToWorkspaceMock.mock.calls[1]?.[0].sandboxRuntime?.backend).toBe(backend);
      const directory = path.join(initial.skillsWorkspaceDir, "skills");
      const marker = path.join(directory, "marker");
      await fs.writeFile(marker, "first");
      const reopened = await prepare();
      expect(reopened.temporarySkills?.reusableSource).toBeUndefined();
      syncSkillsToWorkspaceMock.mockClear();
      await reopened.temporarySkills!.sync();
      expect(syncSkillsToWorkspaceMock).toHaveBeenCalledOnce();
      expect(await fs.readFile(marker, "utf8")).toBe("first");
      enter(next, "second");
      await expect(prepare()).rejects.toThrow("Another agent exec");
      expect(await fs.readFile(marker, "utf8")).toBe("first");
      await first.disposeAsync();
      expect(await fs.readdir(directory)).toEqual([]);
      const local = processOwners.captureNamespacedStateLeaseProcessOwner();
      const namespace = (boot: string, machine: string) =>
        JSON.stringify(["linux", boot, "pid:[1]", machine.repeat(64)]);
      const current = namespace("00000000-0000-4000-8000-000000000001", "a");
      const previousBoot = "00000000-0000-4000-8000-000000000002";
      using _ = vi
        .spyOn(processOwners, "captureNamespacedStateLeaseProcessOwner")
        .mockReturnValue({ ...local, namespace: current });
      const lockPath = `${directory}.lock`;
      const payload = (pid: number, owner: string) =>
        JSON.stringify({ pid, namespace: owner, host: local.host, starttime: local.startedAt });
      const deadPid = 2147483647;
      const foreign = payload(deadPid, namespace(previousBoot, "b"));
      await fs.writeFile(lockPath, foreign);
      await expect(prepare()).rejects.toThrow("Cannot verify the sandbox skills lock owner");
      expect(await fs.readFile(lockPath, "utf8")).toBe(foreign);
      const stale = payload(deadPid, current);
      await fs.writeFile(lockPath, stale);
      const guard = `${lockPath}.reclaim`;
      await fs.mkdir(guard);
      await expect(prepare()).rejects.toThrow(/lock recovery.*skills\.lock\.reclaim.*rmdir/i);
      expect(await fs.readFile(lockPath, "utf8")).toBe(stale);
      await fs.rmdir(guard);
      await prepare();
      await next.disposeAsync();
      await using retry = new AsyncDisposableStack();
      enter(retry, "retry");
      await fs.writeFile(lockPath, payload(local.pid, namespace(previousBoot, "a")));
      const second = await prepare();
      expect(second.skillsWorkspaceDir).toBe(initial.skillsWorkspaceDir);
      const failure = new Error("cannot remove .openclaw-sync.json");
      syncSkillsToWorkspaceMock.mockRejectedValueOnce(failure);
      await expect(second.temporarySkills!.sync()).rejects.toBe(failure);
      await second.temporarySkills!.sync();
    } finally {
      await first.disposeAsync();
      pinRuntimePaths();
    }
  }, 15_000);

  it("materializes skills for shared writable sandboxes even when roots match", async () => {
    syncSkillsToWorkspaceMock.mockClear();
    const workspaceDir = await createSandboxFixtureDir("shared-workspace");
    const userOwnedSandboxSkillsDir = path.join(
      workspaceDir,
      ".openclaw",
      "sandbox-skills",
      "skills",
      "user-owned",
    );
    await fs.mkdir(userOwnedSandboxSkillsDir, { recursive: true });
    await fs.writeFile(path.join(userOwnedSandboxSkillsDir, "SKILL.md"), "# User owned\n");

    const cfg = workspaceConfig({
      mode: "all",
      scope: "shared",
      workspaceAccess: "rw",
      workspaceRoot: workspaceDir,
    });

    const result = await ensureSandboxWorkspaceForSession({
      config: cfg,
      sessionKey: "agent:main:main",
      workspaceDir,
    });

    expect(result?.workspaceDir).toBe(workspaceDir);
    const [syncOptions] = syncSkillsToWorkspaceMock.mock.calls[0] ?? [];
    expect(syncOptions?.sourceWorkspaceDir).toBe(workspaceDir);
    expect(syncOptions?.targetWorkspaceDir).toContain(
      path.join(".openclaw", "sandbox", "skills-workspaces"),
    );
    expect(syncOptions?.targetWorkspaceDir).toMatch(
      /[\\/]shared-[a-f0-9]{8}[\\/]\.openclaw[\\/]sandbox-skills$/,
    );
    expect(syncOptions?.targetWorkspaceDir).not.toBe(
      path.join(workspaceDir, ".openclaw", "sandbox-skills"),
    );
    await expect(
      fs.readFile(path.join(userOwnedSandboxSkillsDir, "SKILL.md"), "utf8"),
    ).resolves.toBe("# User owned\n");
  }, 15_000);
});
