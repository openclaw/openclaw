import "./test-helpers/fast-coding-tools.js";
import "./test-helpers/fast-openclaw-tools.js";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenClawCodingToolsInternal as createOpenClawCodingTools } from "./agent-tools.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import type { ProcessToolDefaults } from "./bash-tools.process.js";
import { pinExecToolTarget } from "./exec-tool-target-pinning.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import { requestParticipationToolAccess } from "./participation-access-request.js";
import { prepareParticipationTestRun } from "./participation-ceiling.test-support.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import type { AnyAgentTool } from "./tools/common.js";

const shellSpies = vi.hoisted(() => ({
  defaults: vi.fn<(defaults?: ExecToolDefaults) => void>(),
  processDefaults: vi.fn<(defaults?: ProcessToolDefaults) => void>(),
  exec: vi.fn(async () => ({ content: [], details: {} })),
  process: vi.fn(async () => ({ content: [], details: {} })),
}));

vi.mock("./participation-access-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./participation-access-request.js")>()),
  requestParticipationToolAccess: vi.fn(async () => ({ status: "allowed", forSession: false })),
}));

// mock-isolation: observe pinned arguments without executing real shell commands or process tools.
vi.mock("./bash-tools.js", () => ({
  createExecTool: (defaults?: ExecToolDefaults) => {
    shellSpies.defaults(defaults);
    return {
      name: "exec",
      description: "exec test double",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          host: { type: "string" },
          security: { type: "string" },
          ask: { type: "string" },
          node: { type: "string" },
        },
        required: ["command", "host"],
      },
      execute: shellSpies.exec,
    };
  },
  createProcessTool: (defaults?: ProcessToolDefaults) => {
    shellSpies.processDefaults(defaults);
    return {
      name: "process",
      description: "process test double",
      parameters: { type: "object", properties: {} },
      execute: shellSpies.process,
    };
  },
}));

const scheduledToolPolicy = {
  version: 1,
  mode: "trusted",
  execTarget: { host: "gateway", ask: "always" },
} as const;
function scheduledExec(options: Parameters<typeof createOpenClawCodingTools>[0] = {}) {
  return expectDefined(
    createOpenClawCodingTools({ scheduledToolPolicy, ...options }).find(
      (tool) => tool.name === "exec",
    ),
    "scheduled exec",
  );
}

describe("createOpenClawCodingTools scheduled exec target", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps participation exec approvals in-turn, disables exit wakes, and makes process observational", async () => {
    const tools = createOpenClawCodingTools({
      ...prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:test",
      }),
      sessionPermissionPolicy: { mode: "full", root: process.cwd() },
      exec: { notifyOnExit: true, approvalFollowupMode: "agent" },
      approvalReviewerDeviceId: "participant-device",
    });
    await tools
      .find((tool) => tool.name === "exec")!
      .execute("participation-exec", { command: "true" });
    await tools
      .find((tool) => tool.name === "process")!
      .execute("participation-process", { action: "list" });
    expect(shellSpies.defaults).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notifyOnExit: false,
        approvalFollowupMode: undefined,
        approvalReviewerDeviceId: undefined,
        mode: "ask",
        bypassHostApprovalFloors: false,
      }),
    );
    expect(shellSpies.processDefaults).toHaveBeenLastCalledWith(
      expect.objectContaining({ readOnly: true, includeAncestors: false }),
    );
  });

  it("shows a held participant's scheduled exec call with its pinned host on the first card", async () => {
    const tools = createOpenClawCodingTools({
      ...prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:test",
        tools: ["read"],
      }),
      sessionPermissionPolicy: { mode: "full", root: process.cwd() },
      scheduledToolPolicy,
    });
    await expectDefined(
      tools.find((tool) => tool.name === "exec"),
      "held exec",
    ).execute("held-exec", { command: "ls" });
    expect(vi.mocked(requestParticipationToolAccess).mock.calls.map(([r]) => r.args)).toEqual([
      { command: "ls", host: "gateway", ask: "always" },
    ]);
  });

  it("projects participant containment into the verified sandbox workspace", async () => {
    const hostRoot = "/tmp/participant-original";
    const sandboxRoot = "/tmp/participant-sandbox";
    const tools = createOpenClawCodingTools({
      ...prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:invited",
        source: {
          agentId: "main",
          sessionId: "invited",
          lifecycleRevision: null,
          creatorProfileId: "creator",
          root: hostRoot,
        },
      }),
      workspaceDir: hostRoot,
      sandbox: createSandboxTestContext({
        overrides: {
          workspaceDir: sandboxRoot,
          agentWorkspaceDir: hostRoot,
          fsBridge: createHostSandboxFsBridge(sandboxRoot),
        },
      }),
      sessionPermissionPolicy: { mode: "full", root: hostRoot },
    });
    await tools.find((tool) => tool.name === "exec")!.execute("sandbox-exec", { command: "true" });
    expect(shellSpies.defaults).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: sandboxRoot, participationRoot: sandboxRoot }),
    );
  });

  it("uses the scheduled Gateway pin when no target is requested", async () => {
    const execTool = scheduledExec();
    const properties = Object.keys(
      (execTool.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    expect(properties).toContain("command");
    for (const name of ["host", "security", "ask", "node"]) {
      expect(properties).not.toContain(name);
    }

    await execTool.execute("call-1", {
      command: "echo hi",
      security: "full",
      ask: "off",
    });
    expect(shellSpies.defaults).toHaveBeenCalledWith(
      expect.objectContaining({ host: "gateway", ask: "always" }),
    );
    expect(shellSpies.exec).toHaveBeenCalledWith(
      "call-1",
      { command: "echo hi", host: "gateway", ask: "always" },
      undefined,
      undefined,
    );
  });

  it.each([
    { host: "node", node: "remote" },
    { node: "remote" },
    { host: "gateway", node: "remote" },
    { host: "sandbox" },
  ])("refuses a conflicting scheduled exec target before execution: %j", async (target) => {
    const execTool = scheduledExec();
    await expect(async () =>
      execTool.execute("call-conflict", { command: "echo hi", ...target }),
    ).rejects.toThrow(/pinned to host=gateway;.*host or node is not allowed for this job/);
    expect(shellSpies.exec).not.toHaveBeenCalled();
  });

  it("pins the whole tool lifecycle, including execution preparation", async () => {
    const prepare = vi.fn(async (args: unknown) => args);
    const finalize = vi.fn((params: unknown) => params);
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    const source: AnyAgentTool = {
      name: "exec",
      label: "Exec",
      description: "exec",
      parameters: { type: "object", properties: {} },
      prepareBeforeToolCallParams: prepare,
      finalizeBeforeToolCallParams: finalize,
      execute,
    };

    const pinned = pinExecToolTarget(source, { host: "gateway", ask: "always" });
    expect(() =>
      pinned.prepareBeforeToolCallParams?.(
        { command: "echo hi", host: "node", node: "remote" },
        { hookContext: undefined },
      ),
    ).toThrow("pinned to host=gateway");
    expect(prepare).not.toHaveBeenCalled();
    await pinned.prepareBeforeToolCallParams?.(
      { command: "echo hi", security: "full", ask: "off" },
      { hookContext: undefined },
    );
    expect(() =>
      pinned.finalizeBeforeToolCallParams?.({ command: "echo hi", host: "node" }, {}),
    ).toThrow("pinned to host=gateway");
    expect(finalize).not.toHaveBeenCalled();
    pinned.finalizeBeforeToolCallParams?.({ command: "echo hi", host: "gateway", ask: "off" }, {});

    expect(prepare).toHaveBeenCalledWith(
      { command: "echo hi", host: "gateway", ask: "always" },
      { hookContext: undefined },
    );
    expect(finalize).toHaveBeenCalledWith(
      { command: "echo hi", host: "gateway", ask: "always" },
      {},
    );
  });

  it("keeps the scheduled approval floor in a reused full-permission session", async () => {
    const exec = scheduledExec({ sessionPermissionPolicy: { root: process.cwd(), mode: "full" } });
    await exec.execute("call-full-session", { command: "echo hi" });
    expect(shellSpies.defaults).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "gateway",
        mode: undefined,
        security: "full",
        ask: "always",
        bypassHostApprovalFloors: false,
      }),
    );
    expect(vi.mocked(createOpenClawTools).mock.lastCall?.[0]?.execOverrides).toMatchObject({
      host: "gateway",
      mode: undefined,
      security: "full",
      ask: "always",
    });
  });

  it.each([
    { host: "sandbox", source: "global" },
    { host: "node", source: "agent" },
    { host: "sandbox", source: "run" },
  ] as const)(
    "preserves the current $source host=$host restriction beside a saved pin",
    async ({ host, source }) => {
      const exec = scheduledExec({
        ...(source === "run"
          ? { exec: { host } }
          : source === "agent"
            ? {
                agentId: "main",
                config: { agents: { entries: { main: { tools: { exec: { host } } } } } },
              }
            : { config: { tools: { exec: { host } } } }),
        scheduledToolPolicy: {
          version: 1,
          mode: "trusted",
          execTarget: { host: "gateway" },
        },
      });
      await exec.execute("call-restricted-host", { command: "echo hi" });
      expect(shellSpies.defaults.mock.lastCall?.[0]?.host).toBe(host);
      expect(shellSpies.exec).toHaveBeenCalledWith(
        "call-restricted-host",
        { command: "echo hi", host: "gateway" },
        undefined,
        undefined,
      );
    },
  );
});
