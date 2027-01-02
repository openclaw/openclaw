import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { AgentSandboxConfig } from "../config/types.agents-shared.js";
import { resolveExecModePolicy } from "../infra/exec-approvals-core.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createOperationalRunInstanceRef,
  decideSessionExecutionGrant,
  prepareAgentRunAdmission,
  prepareSystemAgentRunAdmission,
} from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { projectAgentToolsExecPolicy } from "./agent-tools.execution-policy.js";
import { resolveExecToolConfig } from "./lazy-exec-tool.js";
import {
  createParticipationTestAuthority,
  prepareParticipationTestRun,
} from "./participation-ceiling.test-support.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { prepareRunSessionPermissionPolicy } from "./session-permission-policy.js";
import { buildConfiguredAgentSystemPrompt } from "./system-prompt-config.js";
import { runWithAgentWorkspaceReadiness } from "./workspace-readiness.js";
import { resolveAttemptWorkspaceSandbox, resolveHarnessWorkspace } from "./workspace-sandbox.js";
import { readRegistryWorktrees } from "./worktrees/registry-read.js";
import { insertRegistryWorktree } from "./worktrees/registry.js";
import { makeWorktreeRecord } from "./worktrees/service.test-support.js";

const sandboxConfig = (sandbox: AgentSandboxConfig) => ({ agents: { defaults: { sandbox } } });
const runParams = (workspaceDir: string, sessionId = "execution") => ({
  workspaceDir,
  sessionId,
  sessionKey: "agent:main:" + sessionId,
  agentId: "main",
});

it("passes the bound checkout to bootstrap before registry publication", async () => {
  await withOpenClawTestState({ label: "prompt-worktree" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const params = runParams(state.workspaceDir, "prompt");
    const { id, branch, repoRoot } = makeWorktreeRecord(state.workspaceDir, "prompt-worktree", {
      ownerId: params.sessionKey,
    });
    await upsertSessionEntryCore(
      { agentId: params.agentId, sessionKey: params.sessionKey },
      {
        sessionId: params.sessionId,
        updatedAt: 1,
        worktree: { id, branch, repoRoot },
        sessionRoot: state.workspaceDir,
        spawnedCwd: state.workspaceDir,
      },
    );
    const waitUntilReady = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    using owner = await runWithAgentWorkspaceReadiness(
      {
        sessionKey: params.sessionKey,
        assertCurrent: vi.fn(),
        isReady: () => false,
        waitUntilReady,
      },
      () => resolveAttemptWorkspaceSandbox({ ...params, config: sandboxConfig({ mode: "off" }) }),
    );
    expect(owner.sessionWorktreePath).toBe(state.workspaceDir);
    expect(waitUntilReady).not.toHaveBeenCalled();
    expect((await readRegistryWorktrees(state.env)).some((row) => row.id === id)).toBe(false);
  });
});

it("records managed workspace use and retains default-mode participant execution policy", async () => {
  await withOpenClawTestState({ label: "workspace-activity" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const params = runParams(state.workspaceDir, "activity");
    const record = makeWorktreeRecord(state.workspaceDir, "activity-worktree", {
      ownerId: params.sessionKey,
    });
    await insertRegistryWorktree(state.env, record);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: params.sessionKey },
      {
        sessionId: params.sessionId,
        updatedAt: 1,
        worktree: { id: record.id, branch: record.branch, repoRoot: record.repoRoot },
      },
    );
    const started = Date.now();
    using owner = await resolveAttemptWorkspaceSandbox({
      ...params,
      config: sandboxConfig({ mode: "off" }),
    });
    const updated = (await readRegistryWorktrees(state.env)).find((row) => row.id === record.id);
    expect(updated?.lastActiveAt).toBeGreaterThanOrEqual(started);
    expect(owner.effectiveCwd).toBe(state.workspaceDir);
    expect(owner.sessionWorktreePath).toBe(record.path);
    expect(owner.sessionPermissionPolicy).toBeUndefined();
    const participationCeiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: params.sessionKey,
      permission: "workspace",
      source: {
        agentId: "main",
        sessionId: params.sessionId,
        lifecycleRevision: null,
        creatorProfileId: "creator",
        root: state.workspaceDir,
      },
    } as const;
    for (const [mode, expected] of [
      ["full", "workspace"],
      ["ask", "guarded"],
      ["allowlist", "guarded"],
      ["deny", "read-only"],
    ] as const) {
      using workspace = await resolveAttemptWorkspaceSandbox({
        ...params,
        sessionRoot: state.workspaceDir,
        admittedRunContext:
          await prepareParticipationTestRun(participationCeiling).preparedRunAdmission.admit(
            "embedded",
          ),
        config: { ...sandboxConfig({ mode: "off" }), tools: { exec: { mode } } },
      });
      expect(workspace.sessionPermissionPolicy).toMatchObject({
        root: state.workspaceDir,
        mode: expected,
      });
      const exec = projectAgentToolsExecPolicy({
        options: {
          ...prepareParticipationTestRun(participationCeiling),
          sessionPermissionPolicy: workspace.sessionPermissionPolicy,
          exec: { mode: expected === "guarded" ? "ask" : mode },
        },
        execConfig: resolveExecToolConfig({ cfg: { tools: { exec: { mode } } } }),
        model: {},
      });
      if (mode === "allowlist") {
        expect(exec).toMatchObject({ security: "allowlist", ask: "off" });
      }
    }
    expect(
      await prepareRunSessionPermissionPolicy({
        root: state.workspaceDir,
        agentId: "main",
        sandboxAvailable: true,
        ...prepareParticipationTestRun(participationCeiling),
      }),
    ).toMatchObject({ mode: "workspace", execPolicy: { security: "allowlist", ask: "on-miss" } });
    using alwaysAsk = await resolveAttemptWorkspaceSandbox({
      ...params,
      admittedRunContext:
        await prepareParticipationTestRun(participationCeiling).preparedRunAdmission.admit(
          "embedded",
        ),
      config: { tools: { exec: { security: "allowlist", ask: "always" } } },
    });
    const exact = projectAgentToolsExecPolicy({
      options: {
        ...prepareParticipationTestRun(participationCeiling),
        sessionPermissionPolicy: alwaysAsk.sessionPermissionPolicy,
      },
      execConfig: resolveExecToolConfig({}),
      model: {},
    });
    expect(
      resolveExecModePolicy({
        ...exact,
        security: exact.security ?? "full",
        ask: exact.ask ?? "off",
      }),
    ).toMatchObject({ security: "allowlist", ask: "always" });
  });
});

it("uses only admitted participation authority for the original root and permission floor", async () => {
  await withOpenClawTestState({ label: "admitted-participation-workspace" }, async (state) => {
    const root = state.path("original-root");
    await fs.mkdir(root);
    const authority = createTestOperatorAuthority({
      canonicalIdentity: null,
      profileId: "guest",
      scopes: [],
      participationCeiling: {
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:original",
        permission: "read-only",
        tools: ["read"],
        source: {
          agentId: "main",
          lifecycleRevision: null,
          sessionId: "original",
          creatorProfileId: "creator",
          root,
        },
      },
    });
    const admission = prepareSystemAgentRunAdmission(
      {},
      "authority-only",
      "main",
      "test",
      undefined,
      authority,
    );
    try {
      using workspace = await resolveAttemptWorkspaceSandbox({
        ...runParams(state.workspaceDir),
        admittedRunContext: await admission.admit("embedded"),
        sessionRoot: state.workspaceDir,
        permissionMode: "full",
      });
      expect(workspace.sessionPermissionRoot).toBe(root);
      expect(workspace.effectiveFsWorkspaceOnly).toBe(true);
      expect(workspace.sessionPermissionPolicy).toMatchObject({ root, mode: "read-only" });
    } finally {
      admission.close();
    }
  });
});

it("keeps destination and participant roots separate from admission through the prompt", async () => {
  await withOpenClawTestState({ label: "invited-participant-roots" }, async (state) => {
    const repo = state.path("repo");
    const destinationRoot = state.path("repo/docs");
    const participantRoot = state.path("guest");
    await fs.mkdir(destinationRoot, { recursive: true });
    await fs.mkdir(participantRoot, { recursive: true });
    const ceiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:invited",
      permission: "workspace",
      source: {
        agentId: "main",
        sessionId: "guest-session",
        lifecycleRevision: null,
        creatorProfileId: "guest",
        root: participantRoot,
      },
    } as const;
    const authority = createParticipationTestAuthority(ceiling);
    const grant = decideSessionExecutionGrant({
      permissionMode: "workspace",
      sessionRoot: destinationRoot,
      operatorAuthority: authority,
    });
    expect(grant).toMatchObject({
      sessionRoot: participantRoot,
      destinationSessionRoot: destinationRoot,
    });
    const admission = prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef("invited-participant-roots"),
      operatorAuthority: authority,
      executionGrant: grant,
      facts: {
        runId: "invited-participant-roots",
        agentId: "main",
        ingress: { kind: "system", boundary: "test", state: "present" },
      },
    });
    try {
      using workspace = await resolveAttemptWorkspaceSandbox({
        ...runParams(state.workspaceDir, "invited"),
        cwd: repo,
        sessionRoot: grant.sessionRoot,
        permissionMode: grant.permissionMode,
        admittedRunContext: await admission.admit("embedded"),
        config: sandboxConfig({ mode: "off" }),
      });
      expect(workspace.sessionPermissionRoot).toBe(participantRoot);
      expect(workspace.sessionPermissionPolicy).toMatchObject({
        root: participantRoot,
        sourceRoot: destinationRoot,
      });
      const promptParams = {
        workspaceDir: state.workspaceDir,
        runtimeCwd: repo,
        config: {},
        toolNames: ["read"],
      };
      const owner = await buildConfiguredAgentSystemPrompt({
        ...promptParams,
        sessionPermissionPolicy: { mode: "workspace", root: destinationRoot },
      });
      const participant = await buildConfiguredAgentSystemPrompt({
        ...promptParams,
        sessionPermissionPolicy: workspace.sessionPermissionPolicy,
        participationCeiling: ceiling,
      });
      const scratchLine = (prompt: string) =>
        prompt.split("\n").find((line) => line.includes("tools.fs.workspaceOnly ON"));
      expect(scratchLine(owner)).toContain(`\`${destinationRoot}/.openclaw/tmp/\``);
      expect(scratchLine(participant)).toBe(scratchLine(owner));
      expect(participant).toContain(`\`${participantRoot}/.openclaw/tmp/\``);
    } finally {
      admission.close();
    }
  });
});

it("keeps cwd authority with the selected local or remote workspace owner", () => {
  const sandbox = createSandboxTestContext({ overrides: { workspaceSource: "managed-worktree" } });
  const prepared = {
    effectiveCwd: "/private",
    effectiveWorkspace: "/private",
    resolvedWorkspace: "/canonical",
    sessionPermissionRoot: "/private",
    sandbox,
  };
  expect(() =>
    resolveHarnessWorkspace("/canonical", { cwd: "/outside" }, prepared, sandbox),
  ).toThrow("cwd override");
  expect(
    resolveHarnessWorkspace(
      "/canonical",
      { cwd: "/remote/subdir", sessionRoot: "/remote" },
      prepared,
      createSandboxTestContext(),
    ),
  ).toEqual({ workspaceDir: "/canonical", cwd: "/remote/subdir", sessionRoot: "/remote" });
});

it("refuses a retired admitted run before creating or preparing its workspace", async () => {
  await withOpenClawTestState({ label: "retired-workspace" }, async (state) => {
    const workspaceDir = state.path("must-not-exist");
    const refusal = expect(
      resolveAttemptWorkspaceSandbox({
        ...runParams(workspaceDir, "retired"),
        config: { agents: { entries: { main: { workspace: workspaceDir } } } },
        admittedRunContext: { operationalRunInstance: { runId: "retired", instanceId: "retired" } },
      }),
    ).rejects;
    await refusal.toThrow("Sandbox preparation requires an active admitted run");
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("keeps writable placement policy without preparing its paths locally", async () => {
  await withOpenClawTestState({ label: "placement-workspace-policy" }, async (state) => {
    const remoteWorkspace = state.path("remote-execution-only");
    const preparation = resolveAttemptWorkspaceSandbox({
      ...runParams(state.workspaceDir, "remote-policy"),
      requireWorkspaceOnly: true,
      config: sandboxConfig({ mode: "all", backend: "unavailable-fixture" }),
      placementSandbox: createSandboxTestContext({
        overrides: {
          workspaceDir: remoteWorkspace,
          agentWorkspaceDir: remoteWorkspace,
          containerWorkdir: "/native/guest",
        },
      }),
    });
    await expect(preparation).resolves.toMatchObject({
      effectiveWorkspace: state.workspaceDir,
      effectiveCwd: state.workspaceDir,
      effectiveFsWorkspaceOnly: true,
      sandbox: null,
    });
    await expect(fs.stat(remoteWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it.each(["realpath", "mkdir"] as const)(
  "rejects workspace preparation revoked during %s",
  async (boundary) => {
    await withOpenClawTestState({ label: "workspace-preparation-authority" }, async (state) => {
      const config = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
      const admission = prepareSystemAgentRunAdmission(config, boundary, "main", "test");
      const admittedRunContext = await admission.admit("embedded");
      using scope = { close: admission.close, [Symbol.dispose]: admission.close };
      using mkdir = vi.spyOn(fs, "mkdir").mockResolvedValue(undefined);
      const resolveRealpath = fs.realpath.bind(fs);
      using realpath = vi.spyOn(fs, "realpath");
      if (boundary === "realpath") {
        realpath.mockImplementation(async (path, options) => {
          if (path === state.workspaceDir) {
            scope.close();
            return state.workspaceDir;
          }
          return resolveRealpath(path, options);
        });
      } else {
        mkdir.mockImplementationOnce(async () => {
          scope.close();
          return undefined;
        });
      }
      await expect(
        resolveAttemptWorkspaceSandbox({
          config,
          ...runParams(state.workspaceDir, "workspace-preparation"),
          placementSandbox: createSandboxTestContext(),
          admittedRunContext,
        }),
      ).rejects.toThrow("This agent run is no longer active. Start a new turn to retry.");
      expect(mkdir).toHaveBeenCalledOnce();
    });
  },
);

it.each([false, true])("uses independent policy session (required=%s)", async (required) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const identity = "UNMATERIALIZED_SANDBOX_IDENTITY";
    await captureRuntimeConfigAsyncReader()();
    const sessionId = required ? "required" : "optional";
    const sessionKey = "agent:main:" + sessionId;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        updatedAt: 1,
        sandboxMode: "off",
        ...(required ? { sandbox: "required" as const } : {}),
      },
    );
    const prepare = () =>
      resolveAttemptWorkspaceSandbox({
        ...runParams(state.workspaceDir),
        sandboxSessionKey: sessionKey,
        config: sandboxConfig({
          mode: required ? "off" : "all",
          ...(required && {
            backend: "ssh",
            ssh: {
              target: "sandbox@example.invalid",
              identityData: { source: "env" as const, provider: "default", id: identity },
            },
          }),
        }),
      });
    if (required) {
      await expect(prepare()).rejects.toMatchObject({
        code: "sandbox_provisioning",
        cause: { code: "SECRET_SURFACE_UNAVAILABLE", ownerId: "agent-sandbox:main" },
      });
      return;
    }
    using mkdir = vi.spyOn(fs, "mkdir");
    const observed = observeHostDataSql();
    using sql = { queries: observed.queries, [Symbol.dispose]: observed.restore };
    expect(await prepare()).toMatchObject({
      sandbox: null,
      sandboxReport: { mode: "all", sandboxed: false },
    });
    expect(mkdir.mock.calls.filter(([dir]) => dir === state.workspaceDir)).toHaveLength(1);
    expect(
      sql.queries.filter((query) => /\bsession_(?:nodes|windows|participants)\b/.test(query)),
    ).toEqual([]);
  });
});

it.each([false, true])(
  "carries the admitted sandbox requirement into a native placement (required=%s)",
  async (required) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const sessionId = required ? "placed-required" : "placed-optional";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:" + sessionId },
        { sessionId, updatedAt: 1, ...(required ? { sandbox: "required" as const } : {}) },
      );
      const placed = { ...createSandboxTestContext(), placement: true as const };
      using workspace = await resolveAttemptWorkspaceSandbox({
        ...runParams(state.workspaceDir, sessionId),
        config: {},
        nativePlacementSandbox: placed,
      });
      expect(workspace.sandbox).toMatchObject({ placement: true });
      expect(workspace.sandbox?.required).toBe(required ? true : undefined);
    });
  },
);

it.each(["off", "all"] as const)(
  "a native placement keeps the session's ordinary sandbox tool policy (mode=%s)",
  async (mode) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const sessionId = `placed-policy-${mode}`;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:" + sessionId },
        { sessionId, updatedAt: 1 },
      );
      const placed = { ...createSandboxTestContext(), placement: true as const, tools: {} };
      using workspace = await resolveAttemptWorkspaceSandbox({
        ...runParams(state.workspaceDir, sessionId),
        config: {
          agents: { defaults: { sandbox: { mode } } },
          tools: { sandbox: { tools: { allow: ["read"] } } },
        },
        nativePlacementSandbox: placed,
      });
      expect(workspace.sandbox).toMatchObject({ placement: true });
      if (mode === "off") {
        expect(workspace.sandbox?.tools).toEqual({});
      } else {
        expect(workspace.sandbox?.tools.allow).toContain("read");
        expect(workspace.sandbox?.tools.allow).not.toContain("exec");
      }
    });
  },
);

it.each([
  [{ mode: "deny" }, undefined],
  [{ mode: "full" }, "guarded"],
] as const)(
  "a sender ceiling keeps an unset target's configured exec %o when it is already as strict",
  async (exec, expectedMode) => {
    await withOpenClawTestState({ label: "sender-ceiling-configured" }, async (state) => {
      const policy = await prepareRunSessionPermissionPolicy({
        root: state.workspaceDir,
        agentId: "main",
        sandboxAvailable: false,
        config: { tools: { exec } },
        permissionCeiling: "guarded",
      });
      expect(policy?.mode).toBe(expectedMode);
    });
  },
);
