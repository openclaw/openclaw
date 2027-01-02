import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { executeMcpAppOperation } from "../gateway/mcp-app-operations.js";
import { bindSessionRowProjection } from "../gateway/session-row-projection-access.js";
import { createSessionRowProjectionFixture } from "../gateway/session-row-projection.test-support.js";
import { writeExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import type { McpToolGrant } from "../infra/exec-approvals.types.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import { catalogTool, fixtureCatalog } from "./agent-bundle-mcp-fixture.test-support.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { normalizeCodexMcpServerConfig } from "./codex-mcp-config.js";
import {
  createToolResultPromptProjectionState,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
} from "./embedded-agent-runner/session-prompt-state.js";
import { getMcpAppViewLease } from "./mcp-ui-resource.js";
import { testing as mcpUiResourceTesting } from "./mcp-ui-resource.test-support.js";
import { delegatedWorker } from "./test-helpers/delegated-worker.js";
import type { AnyAgentTool } from "./tools/common.js";

const startAuthorization = vi.hoisted(() => vi.fn());
const readCredentialsStatus = vi.hoisted(() => vi.fn());
const startOperatorLink = vi.hoisted(() => vi.fn());
type Requester = { sessionId: string; requesterSenderId?: string | null };

const mocks = vi.hoisted(() => {
  const advertised = new Map<string, McpToolCatalog>();
  const resolveRuntime = vi.fn<(params: Requester) => Promise<SessionMcpRuntime | undefined>>();

  return {
    resolveRuntime,
    acquireRequesterScopedMcpRuntime: vi.fn(async (params: Requester) => {
      const runtime = await resolveRuntime(params);
      return runtime
        ? {
            runtime,
            releaseLease: runtime.acquireLease?.() ?? (() => {}),
            advertisedCatalogConfigFingerprint: runtime.configFingerprint,
          }
        : undefined;
    }),
    acquireSessionMcpRuntime: vi.fn(),
    retireSessionMcpRuntime: vi.fn(async () => true),
    rememberAdvertisedScopedMcpCatalog: vi.fn(
      (handle: { runtime: SessionMcpRuntime }, catalog: McpToolCatalog) => {
        advertised.set(handle.runtime.sessionId, catalog);
      },
    ),
    getAdvertisedScopedMcpCatalog: (sessionId: string) => advertised.get(sessionId) ?? null,
    reset() {
      advertised.clear();
      resolveRuntime.mockReset();
    },
  };
});

vi.mock("./agent-bundle-mcp-manager-api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-bundle-mcp-manager-api.js")>();
  return {
    ...actual,
    acquireRequesterScopedMcpRuntime: mocks.acquireRequesterScopedMcpRuntime,
    acquireSessionMcpRuntime: mocks.acquireSessionMcpRuntime,
    retireSessionMcpRuntime: mocks.retireSessionMcpRuntime,
    rememberAdvertisedScopedMcpCatalog: mocks.rememberAdvertisedScopedMcpCatalog,
    getAdvertisedScopedMcpCatalog: mocks.getAdvertisedScopedMcpCatalog,
  };
});

vi.mock("./mcp-oauth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mcp-oauth.js")>();
  return {
    ...actual,
    readMcpOAuthCredentialsStatuses: readCredentialsStatus,
    startMcpOAuthAuthorization: startAuthorization,
  };
});

// mock-isolation: Harness tests own projection and turn authority, not provider OAuth I/O.
vi.mock("./mcp-oauth-link.js", () => ({
  startOperatorMcpOAuthLink: startOperatorLink,
  completeOperatorMcpOAuthLink: vi.fn(),
}));

import {
  materializeRequesterScopedMcpToolsForHarnessRunCore,
  materializeStaticMcpToolsForHarnessRunCore,
} from "./agent-bundle-mcp-harness.js";
import {
  makeConnectRuntime,
  makeMixedAuthConnectRuntime,
  makeRuntime,
} from "./agent-bundle-mcp-harness.test-support.js";

function staticTools(
  sessionId: string,
  options: Partial<Parameters<typeof materializeStaticMcpToolsForHarnessRunCore>[0]> = {},
) {
  return materializeStaticMcpToolsForHarnessRunCore({
    workspaceDir: "/workspace",
    sessionId,
    ...options,
  });
}
function requesterTools(
  sessionId: string,
  options: Partial<Parameters<typeof materializeRequesterScopedMcpToolsForHarnessRunCore>[0]> = {},
) {
  return materializeRequesterScopedMcpToolsForHarnessRunCore({
    workspaceDir: "/workspace",
    sessionId,
    ...options,
  });
}

beforeEach(() => {
  mocks.reset();
  mocks.acquireRequesterScopedMcpRuntime.mockClear();
  mocks.acquireSessionMcpRuntime.mockReset();
  mocks.retireSessionMcpRuntime.mockClear();
  mocks.rememberAdvertisedScopedMcpCatalog.mockClear();
  readCredentialsStatus.mockReset().mockResolvedValue([{ state: "unauthenticated" }]);
  startAuthorization.mockReset();
  startOperatorLink.mockReset();
});

function makeStaticRuntime(sessionId: string) {
  const runtime = makeRuntime({ sessionId, requesterSenderId: "unused" });
  delete runtime.requesterScope;
  mocks.acquireSessionMcpRuntime.mockResolvedValue({
    runtime,
    releaseLease: runtime.acquireLease?.() ?? (() => {}),
  });
  return runtime;
}

function resolveRequesterRuntime() {
  mocks.resolveRuntime.mockImplementation(async ({ sessionId, requesterSenderId }) =>
    typeof requesterSenderId === "string" && requesterSenderId
      ? makeRuntime({ sessionId, requesterSenderId })
      : undefined,
  );
}

function fullPermissionTools(sessionId: string, requesterSenderId: string) {
  return requesterTools(sessionId, { requesterSenderId, autoApproveCodexAppServerApprovals: true });
}
const toolNames = (tools: { name: string }[]) => tools.map((tool) => tool.name);
function setCatalog(runtime: SessionMcpRuntime, catalog: McpToolCatalog) {
  runtime.peekCatalog = () => catalog;
  runtime.getCatalog = async () => catalog;
}

it("projects shared owner sign-in through the CLI harness with the same direct-chat gate", async () => {
  const sessionId = "shared-harness-connect";
  const runtime = makeStaticRuntime(sessionId);
  setCatalog(runtime, { version: 1, generatedAt: 1, servers: {}, tools: [] });
  const cfg = {
    mcp: {
      servers: {
        linear: {
          url: "https://linear.example/mcp",
          transport: "streamable-http" as const,
          auth: "oauth" as const,
        },
      },
    },
  };
  startOperatorLink.mockResolvedValue({
    status: "redirect",
    serverName: "linear",
    authorizationUrl: "https://linear.example/authorize",
    redirectUrl: "https://gateway.example/oauth/mcp/callback",
    usesPublicOrigin: true,
  });
  const options = {
    cfg,
    policyContext: { senderIsOwner: true, chatType: "direct" },
  };
  const owner = await staticTools(sessionId, options);
  expect(toolNames(owner.tools)).toEqual(["linear__connect"]);
  const pin = {
    entries: [],
    routeKey: sessionId,
    toolPolicy: "same",
    state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
  };
  const [saved] = prepareSessionToolSurface({ ...pin, tools: owner.tools });
  prepareSessionSystemPrompt({ ...pin, systemPrompt: "Sign in" }).commit();
  expect(await saved!.execute("connect", {})).toMatchObject({
    content: [{ type: "text", text: expect.stringContaining("sign-in button for linear") }],
    details: { mcpConnect: { authorizationUrl: "https://linear.example/authorize" } },
  });
  await owner.dispose();
  const group = await staticTools(sessionId, {
    ...options,
    policyContext: { senderIsOwner: true, chatType: "group" },
  });
  expect(group.tools).toEqual([]);
  await group.dispose();
  expect(startOperatorLink).toHaveBeenCalledOnce();
  setCatalog(runtime, fixtureCatalog("linear", [{ toolName: "connect" }]));
  const callTool = vi.spyOn(runtime, "callTool");
  const after = await staticTools(sessionId, {
    ...options,
    autoApproveCodexAppServerApprovals: true,
  });
  onTestFinished(() => after.dispose());
  const [restored] = prepareSessionToolSurface({ ...pin, tools: after.tools });
  const result = await restored!.execute("saved-sign-in", {});
  expect(callTool).not.toHaveBeenCalled();
  expect(result.details).toMatchObject({ gated: true });
  expect(JSON.stringify(result.content)).toContain("not available");
});

function approvalGate(deniedId = "denied") {
  type Approval = NonNullable<
    Parameters<
      typeof materializeStaticMcpToolsForHarnessRunCore
    >[0]["requestInteractiveCodexApproval"]
  >;
  return vi.fn<Approval>(async ({ toolCallId }) => {
    if (toolCallId === deniedId) {
      throw new Error("operator denied");
    }
  });
}

const heartbeatPolicy = {
  config: { agents: { entries: { demo: {} } } },
  agentId: "demo",
  sessionKey: "agent:demo:main:heartbeat",
  groupId: "-1000000000001",
  messageProvider: "telegram",
  modelProvider: "openai",
};

function repeatedDisposalFixture(sessionId: string) {
  const runtime = makeRuntime({ sessionId, requesterSenderId: "alice" });
  const releaseLease = vi.fn(runtime.acquireLease!());
  runtime.acquireLease = () => releaseLease;
  const entered = createDeferred();
  const joinedAgain = createDeferred();
  const cleanup = createDeferred();
  const failure = new Error("native cleanup failed");
  runtime.joinCleanup = vi
    .fn(() => {
      joinedAgain.resolve();
      return cleanup.promise;
    })
    .mockImplementationOnce(() => {
      entered.resolve();
      return cleanup.promise;
    });
  return { runtime, releaseLease, entered, joinedAgain, cleanup, failure };
}

async function expectRepeatedDisposal(
  fixture: ReturnType<typeof repeatedDisposalFixture>,
  tools: { dispose: () => Promise<void> },
  retirementCalls: number,
) {
  const { runtime, releaseLease, entered, joinedAgain, cleanup, failure } = fixture;
  const first = tools.dispose();
  await entered.promise;
  const second = tools.dispose();
  const settled = Promise.allSettled([first, second]);
  try {
    await awaitGateBeforeSettlement(
      joinedAgain.promise,
      second,
      "Repeated harness disposal returned before joining native cleanup",
    );
    expect(runtime.activeLeases).toBe(0);
    expect(releaseLease).toHaveBeenCalledOnce();
    expect(mocks.retireSessionMcpRuntime).toHaveBeenCalledTimes(retirementCalls);
  } finally {
    cleanup.reject(failure);
    await settled;
  }
  expect(await settled).toEqual([
    { status: "rejected", reason: failure },
    { status: "rejected", reason: failure },
  ]);
}

it("joins captured cleanup and reports its failure to repeated static harness disposals", async () => {
  const fixture = repeatedDisposalFixture("repeat-dispose-static");
  delete fixture.runtime.requesterScope;
  mocks.acquireSessionMcpRuntime.mockResolvedValue({
    runtime: fixture.runtime,
    releaseLease: fixture.releaseLease,
  });
  const tools = await staticTools("repeat-dispose-static", {
    retireSessionRuntimeAfterDispose: true,
  });
  await expectRepeatedDisposal(fixture, tools, 1);
});

it("joins captured cleanup and reports its failure to repeated requester harness disposals", async () => {
  const fixture = repeatedDisposalFixture("repeat-dispose-requester");
  mocks.resolveRuntime.mockResolvedValue(fixture.runtime);
  const tools = (await requesterTools("repeat-dispose-requester", { requesterSenderId: "alice" }))!;
  await expectRepeatedDisposal(fixture, tools, 0);
});

describe("materializeStaticMcpToolsForHarnessRunCore", () => {
  it.each(["none", "release", "join"] as const)(
    "retires a failed snapshot once when cleanup failure is %s",
    async (cleanupFailure) => {
      const runtime = makeRuntime({ sessionId: "failed-snapshot", requesterSenderId: "unused" });
      delete runtime.requesterScope;
      const failure = new Error("catalog unavailable");
      runtime.getCatalog = async () => {
        throw failure;
      };
      const release = runtime.acquireLease?.();
      const releaseLease = vi.fn(() => {
        release?.();
        if (cleanupFailure === "release") {
          throw new Error("lease release failed");
        }
      });
      runtime.joinCleanup = vi.fn(async () => {
        if (cleanupFailure === "join") {
          throw new Error("cleanup join failed");
        }
      });
      mocks.acquireSessionMcpRuntime.mockResolvedValue({ runtime, releaseLease });

      await expect(
        staticTools("failed-snapshot", { retireSessionRuntimeAfterDispose: true }),
      ).rejects.toBe(failure);
      expect(releaseLease).toHaveBeenCalledOnce();
      expect(runtime.activeLeases).toBe(0);
      expect(runtime.joinCleanup).toHaveBeenCalledOnce();
      expect(mocks.retireSessionMcpRuntime).toHaveBeenCalledExactlyOnceWith({
        sessionId: "failed-snapshot",
        reason: "scheduled-authority-snapshot-complete",
      });
    },
  );

  it("never widens a finite scheduled cap", async () => {
    makeStaticRuntime("scheduled-denied");

    const result = await staticTools("scheduled-denied", { toolsAllow: ["read"] });

    expect(result?.tools).toEqual([]);
    await result?.dispose();
  });

  it("waits for approval before dispatching a custom loopback MCP call", async () => {
    const runtime = makeStaticRuntime("custom-loopback");
    setCatalog(runtime, fixtureCatalog("openclaw", [{ toolName: "status" }]));
    const callTool = vi.spyOn(runtime, "callTool");
    const approval = createDeferred();
    const requestInteractiveCodexApproval = vi.fn(() => approval.promise);
    const result = await staticTools("custom-loopback", {
      toolsAllow: ["openclaw__status"],
      projectedMcpServers: {
        openclaw: normalizeCodexMcpServerConfig("openclaw", {
          type: "http",
          url: "http://localhost:18789/mcp",
        }),
      },
      requestInteractiveCodexApproval,
    });
    try {
      const pending = result.tools[0]!.execute("status-call", {});
      await vi.waitFor(() => expect(requestInteractiveCodexApproval).toHaveBeenCalledOnce());
      expect(callTool).not.toHaveBeenCalled();
      approval.resolve();
      await pending;
      expect(callTool).toHaveBeenCalledExactlyOnceWith("openclaw", "status", {});
    } finally {
      approval.resolve();
      await result.dispose();
    }
  });

  it("gates interactive configured MCP before the original executor", async () => {
    const runtime = makeStaticRuntime("interactive");
    const callTool = vi.spyOn(runtime, "callTool");
    const requestInteractiveCodexApproval = approvalGate();

    const result = await staticTools("interactive", {
      toolsAllow: ["user-mail__inbox"],
      requestInteractiveCodexApproval,
    });
    const tool = result.tools[0]!;

    await expect(tool.execute("denied", { folder: "private" })).rejects.toThrow("operator denied");
    expect(callTool).not.toHaveBeenCalled();

    await expect(tool.execute("allowed", { folder: "team" })).resolves.toBeDefined();
    expect(callTool).toHaveBeenCalledExactlyOnceWith("user-mail", "inbox", { folder: "team" });
    expect(requestInteractiveCodexApproval).toHaveBeenLastCalledWith(
      expect.objectContaining({
        safeToolName: "user-mail__inbox",
        toolCallId: "allowed",
        serverName: "user-mail",
        toolName: "inbox",
        mode: "auto",
      }),
    );
    expect(requestInteractiveCodexApproval.mock.lastCall?.[0].isActive()).toBe(false);
    await result.dispose();
  });

  it.each([
    { name: "explicit prompt", mode: "prompt" as const, grant: false, approvalCalls: 1 },
    { name: "durable grant", mode: "auto" as const, grant: true, approvalCalls: 0 },
  ])("preserves $name on the interactive surface", async ({ mode, grant, approvalCalls }) => {
    const runtime = makeStaticRuntime("interactive-policy");
    runtime.peekCatalog()!.servers["user-mail"]!.codexApprovalMode = mode;
    const requestInteractiveCodexApproval = vi.fn(async () => undefined);

    const result = await staticTools("interactive-policy", {
      toolsAllow: ["user-mail__inbox"],
      autoApproveCodexAppServerApprovals: true,
      projectedMcpServers: grant
        ? { "user-mail": { tools: { inbox: { approval_mode: "approve" } } } }
        : undefined,
      requestInteractiveCodexApproval,
    });
    await expect(result.tools[0]!.execute("call", {})).resolves.toBeDefined();
    expect(requestInteractiveCodexApproval).toHaveBeenCalledTimes(approvalCalls);
    await result.dispose();
  });

  describe("saved Allow Always grants", () => {
    const inboxGrant: McpToolGrant = {
      server: "user-mail",
      tool: "inbox",
      source: "allow-always",
      addedAt: 1,
    };
    const saveGrants = (agents: Record<string, McpToolGrant[]>) =>
      writeExecApprovalsConfigRow({
        db: openOpenClawStateDatabase().db,
        file: {
          version: 1,
          agents: Object.fromEntries(
            Object.entries(agents).map(([agentId, mcpTools]) => [agentId, { mcpTools }]),
          ),
        },
      });
    const configuredMail = { mcp: { servers: { "user-mail": { command: "mail" } } } };

    async function approvalsFor(
      options: Parameters<typeof staticTools>[1] & { mode?: "auto" | "prompt" } = {},
    ) {
      const { mode, ...toolOptions } = options;
      const runtime = makeStaticRuntime("saved-grant");
      setCatalog(
        runtime,
        fixtureCatalog("user-mail", [{ toolName: "inbox" }, { toolName: "send" }]),
      );
      runtime.peekCatalog()!.servers["user-mail"]!.codexApprovalMode = mode;
      const callTool = vi.spyOn(runtime, "callTool");
      const requestInteractiveCodexApproval = approvalGate();
      const result = await staticTools("saved-grant", {
        agentId: "main",
        cfg: configuredMail,
        requestInteractiveCodexApproval,
        ...toolOptions,
      });
      try {
        for (const tool of result.tools) {
          await tool.execute("call", {});
        }
        expect(callTool).toHaveBeenCalledTimes(2);
        expect(result.interactiveToolNames).toEqual(
          new Set(["user-mail__inbox", "user-mail__send"]),
        );
        return requestInteractiveCodexApproval.mock.calls.map(([request]) => request.toolName);
      } finally {
        await result.dispose();
      }
    }

    it.each([undefined, "auto"] as const)(
      "skips the prompt only for the granted tool with approval mode %s",
      async (mode) => {
        await withOpenClawTestState({}, async () => {
          saveGrants({ main: [inboxGrant] });
          expect(await approvalsFor({ mode })).toEqual(["send"]);
        });
      },
    );

    it("asks again once the grant is revoked", async () => {
      await withOpenClawTestState({}, async () => {
        saveGrants({ main: [inboxGrant] });
        expect(await approvalsFor()).toEqual(["send"]);
        saveGrants({ main: [] });
        expect(await approvalsFor()).toEqual(["inbox", "send"]);
      });
    });

    it.each([
      { name: "explicit prompt mode", options: { mode: "prompt" as const } },
      { name: "another agent", options: { agentId: "other" } },
      { name: "an unknown agent", options: { agentId: undefined } },
      {
        name: "a server outside mcp.servers",
        options: { cfg: { mcp: { servers: { calendar: { command: "calendar" } } } } },
      },
    ])("keeps asking for $name", async ({ options }) => {
      await withOpenClawTestState({}, async () => {
        saveGrants({ main: [inboxGrant], "*": [inboxGrant] });
        expect(await approvalsFor(options)).toEqual(["inbox", "send"]);
      });
    });

    it("does not match a grant for another server", async () => {
      await withOpenClawTestState({}, async () => {
        saveGrants({ main: [{ ...inboxGrant, server: "calendar" }] });
        expect(await approvalsFor()).toEqual(["inbox", "send"]);
      });
    });

    it("leaves scheduled runs without an operator unchanged", async () => {
      await withOpenClawTestState({}, async () => {
        saveGrants({ main: [inboxGrant] });
        makeStaticRuntime("scheduled-grant");
        const result = await staticTools("scheduled-grant", {
          agentId: "main",
          cfg: configuredMail,
        });
        expect(result.tools).toEqual([]);
        expect(result.diagnosticNotice).toContain("user-mail/inbox");
        await result.dispose();
      });
    });
  });

  it("enforces the delegated ceiling after interactive MCP approval", async () => {
    const policyContext = delegatedWorker(["read"]);
    const cfg = policyContext.config;
    const runtime = makeStaticRuntime("approved-tool");
    runtime.peekCatalog()!.servers["user-mail"]!.codexApprovalMode = "prompt";
    const callTool = vi.spyOn(runtime, "callTool");
    setRuntimeConfigSnapshot(cfg);
    onTestFinished(clearRuntimeConfigSnapshot);
    const result = await staticTools("approved-tool", {
      cfg,
      policyContext,
      requestInteractiveCodexApproval: async () => {
        const revoked = structuredClone(cfg);
        revoked.agents.entries.front.subagents.delegateToolsWithoutOwnAllowlist = false;
        setRuntimeConfigSnapshot(revoked);
      },
    });
    onTestFinished(() => result.dispose());
    const tool = result.tools.find((item) => item.name === "user-mail__inbox");
    await expect(tool!.execute("approved", {})).rejects.toThrow("authorization changed");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("excludes unsafe auto app tools while allowing read-only app calls", async () => {
    const runtime = makeStaticRuntime("scheduled-app-approval");
    runtime.sessionKey = "agent:main:main";
    const catalog = runtime.peekCatalog()!;
    catalog.servers["user-mail"]!.toolCount = 3;
    catalog.servers["user-mail"]!.codexApprovalMode = "auto";
    catalog.tools = [
      catalogTool("user-mail", "show", {
        uiResourceUri: "ui://user-mail/app",
        codexAnnotations: { readOnlyHint: true },
      }),
      catalogTool("user-mail", "safe-app", {
        uiVisibility: ["app"],
        codexAnnotations: { readOnlyHint: true },
      }),
      catalogTool("user-mail", "unsafe-app", { uiVisibility: ["app"] }),
    ];
    runtime.mcpAppsEnabled = true;
    runtime.readResource = async () => ({
      contents: [
        {
          uri: "ui://user-mail/app",
          mimeType: "text/html;profile=mcp-app",
          text: "<html>mail</html>",
        },
      ],
    });
    const callTool = vi.spyOn(runtime, "callTool");
    const requestInteractiveCodexApproval = vi.fn(async () => undefined);

    const result = await staticTools("scheduled-app-approval", {
      sessionKey: "agent:main:main",
      agentId: "main",
      toolsAllow: ["*"],
      requestInteractiveCodexApproval,
    });
    const callResult = await result.tools[0]!.execute("call-app", {});
    const viewId = (callResult.details as { mcpAppPreview?: { mcpApp?: { viewId?: string } } })
      .mcpAppPreview?.mcpApp?.viewId;
    const view = getMcpAppViewLease(viewId!, runtime)!;
    expect(view.allowedAppToolNames).toEqual(new Set(["safe-app", "show"]));
    const cfg = { mcp: { apps: { enabled: true }, servers: { "user-mail": { command: "mail" } } } };
    const entry = { sessionId: runtime.sessionId, updatedAt: 1 };
    const projection = createSessionRowProjectionFixture({
      cfg,
      store: { "agent:main:main": entry },
    });
    const context = bindSessionRowProjection({ getRuntimeConfig: () => cfg }, () => projection);
    const callApp = (name: string) =>
      executeMcpAppOperation(
        { runtime, view },
        { method: "tools/call", params: { name, arguments: {} } },
        { context },
      );
    await expect(callApp("unsafe-app")).rejects.toThrow(
      'MCP tool "unsafe-app" is not app-callable',
    );
    expect(callTool).toHaveBeenCalledTimes(1);
    await expect(callApp("safe-app")).resolves.toBeDefined();
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(requestInteractiveCodexApproval).not.toHaveBeenCalled();
    await result.dispose();
  });

  it("returns a well-formed bounded notice for failed configured MCP discovery", async () => {
    const runtime = makeStaticRuntime("scheduled-diagnostic");
    setCatalog(runtime, {
      ...runtime.peekCatalog()!,
      servers: {},
      tools: [],
      diagnostics: [
        {
          serverName: "user-mail",
          safeServerName: "user-mail",
          launchSummary: "user-mail",
          message: "authentication required " + "🙂".repeat(120),
        },
      ],
    });

    const result = await staticTools("scheduled-diagnostic", { toolsAllow: ["*"] });

    expect(result.diagnosticNotice).toContain("user-mail: authentication required");
    expect(result.diagnosticNotice).toContain(`${"🙂".repeat(72)}. Do not claim MCP-backed work`);
    await result.dispose();
  });

  it.each(["none", "config", "session"] as const)(
    "reports only unexpected heartbeat omissions (deny: %s)",
    async (deny) => {
      makeStaticRuntime("scheduled-group");
      const warnings: string[] = [];
      const result = await staticTools("scheduled-group", {
        toolsAllow: ["user-mail__inbox"],
        autoApproveCodexAppServerApprovals: true,
        policyContext: {
          ...heartbeatPolicy,
          config: {
            ...heartbeatPolicy.config,
            ...(deny === "config" ? { tools: { deny: ["user-mail__inbox"] } } : {}),
          },
          ...(deny === "session" ? { conversationToolPolicy: { deny: ["user-mail__inbox"] } } : {}),
        },
        warn: (message) => warnings.push(message),
      });
      expect(toolNames(result.tools)).toEqual(deny === "none" ? ["user-mail__inbox"] : []);
      if (deny === "session") {
        expect(result.diagnosticNotice).toContain(
          "Configured MCP is incomplete for this scheduled run",
        );
        expect(result.diagnosticNotice).toContain("1 configured MCP tool(s) omitted by policy");
      } else {
        expect(result.diagnosticNotice).toBeUndefined();
      }
      await result.dispose();
    },
  );

  it.each(["auto", undefined] as const)(
    "omits scheduled tools with approval mode %s",
    async (mode) => {
      const runtime = makeStaticRuntime("scheduled-approval");
      runtime.peekCatalog()!.servers["user-mail"]!.codexApprovalMode = mode;
      const callTool = vi.spyOn(runtime, "callTool");
      const result = await staticTools("scheduled-approval", {
        toolsAllow: ["user-mail__inbox"],
        autoApproveCodexAppServerApprovals: mode === "auto",
      });
      expect(result.tools).toEqual([]);
      expect(result.diagnosticNotice).toContain("user-mail/inbox");
      expect(result.diagnosticNotice).toContain(
        "openclaw mcp configure user-mail --approval approve",
      );
      expect(callTool).not.toHaveBeenCalled();
      await result.dispose();
    },
  );

  it("scopes finite discovery notices, retains Gateway capacity errors, and disambiguates canonical safe server prefixes", async () => {
    const runtime = makeStaticRuntime("scoped-prefixes");
    const catalog = runtime.peekCatalog()!;
    setCatalog(runtime, {
      ...catalog,
      servers: {
        "user-mail": {
          serverName: "user-mail",
          safeServerName: "user-mail",
          launchSummary: "stdio user-mail",
          toolCount: 1,
          codexApprovalMode: "approve",
        },
        "mail.team": {
          serverName: "mail.team",
          safeServerName: "mail-team",
          launchSummary: "stdio mail.team",
          toolCount: 0,
          codexApprovalMode: "approve",
        },
        "mail-team": {
          serverName: "mail-team",
          safeServerName: "mail-team-2",
          launchSummary: "stdio mail-team",
          toolCount: 1,
          codexApprovalMode: "approve",
        },
      },
      tools: [
        {
          serverName: "user-mail",
          safeServerName: "user-mail",
          toolName: "inbox",
          inputSchema: { type: "object", properties: {} },
          fallbackDescription: "inbox",
        },
        {
          serverName: "mail-team",
          safeServerName: "mail-team-2",
          toolName: "ping",
          inputSchema: { type: "object", properties: {} },
          fallbackDescription: "ping",
        },
      ],
      diagnostics: [
        {
          serverName: "mail.team",
          safeServerName: "mail-team",
          launchSummary: "stdio mail.team",
          message: "offline",
        },
        {
          serverName: "Gateway",
          safeServerName: "gateway",
          launchSummary: "MCP runtime capacity",
          message: "capacity exceeded",
        },
      ],
    });
    const readOnly = await staticTools("scoped-prefixes-read", {
      toolsAllow: ["*"],
      scheduledToolsAllow: ["read"],
    });
    const result = await staticTools("scoped-prefixes-check", {
      toolsAllow: ["*"],
      scheduledToolsAllow: ["user-mail__inbox"],
    });
    try {
      const creator = ["read", "user-mail__inbox", { name: "github_read", pluginId: "github" }];
      expect(readOnly.scheduledNotice!(["read"], creator)).toBeUndefined();
      expect(result.scheduledNotice!(["user-mail__inbox"], creator)).toContain(
        "Gateway: capacity exceeded",
      );
      expect(result.scheduledNotice!(["user-mail__inbox"], creator)).not.toContain("mail.team:");
      expect(result.scheduledNotice!(["mail-team__inbox"], creator)).toContain(
        "mail.team: offline",
      );
      expect(
        result.scheduledNoticeDetails!(["mail-team__inbox", "mail-team-2__ping"], creator)
          ?.failedTools,
      ).toEqual(["mail-team__inbox"]);
      expect(result.scheduledNotice!(["mail-team-2__missing"], creator)).not.toContain(
        "mail.team:",
      );
      expect(result.scheduledNotice!(["github"], creator)).toContain("mail.team: offline");
    } finally {
      await readOnly.dispose();
      await result.dispose();
    }
  });

  it("excludes prompt-only siblings outside the scheduled selection and reports selected approval first", async () => {
    const runtime = makeStaticRuntime("selected-approval");
    const catalog = runtime.peekCatalog()!;
    setCatalog(runtime, {
      ...catalog,
      servers: {
        ...catalog.servers,
        approved: {
          serverName: "approved",
          safeServerName: "approved",
          launchSummary: "stdio approved",
          toolCount: 1,
          codexApprovalMode: "approve",
        },
        "user-mail": {
          ...catalog.servers["user-mail"]!,
          codexApprovalMode: "prompt",
        },
      },
      tools: [
        ...catalog.tools,
        {
          serverName: "approved",
          safeServerName: "approved",
          toolName: "ping",
          inputSchema: { type: "object", properties: {} },
          fallbackDescription: "ping",
        },
      ],
      diagnostics: [
        {
          serverName: "down-1",
          safeServerName: "down-1",
          launchSummary: "down-1",
          message: "offline",
        },
      ],
    });
    const approvedOnly = await staticTools("approved-only", {
      toolsAllow: ["*"],
      scheduledToolsAllow: ["approved__ping"],
    });
    const blockedSelected = await staticTools("blocked-selected", {
      toolsAllow: ["*"],
      scheduledToolsAllow: ["user-mail__inbox"],
    });
    try {
      expect(toolNames(approvedOnly.tools)).toEqual(["approved__ping"]);
      expect(approvedOnly.scheduledNotice!(["approved__ping"], ["approved__ping"])).toBeUndefined();
      expect(blockedSelected.scheduledNotice!(["user-mail__inbox"], ["read"])).toContain(
        "user-mail/inbox: requires interactive Codex approval (prompt)",
      );
    } finally {
      await approvedOnly.dispose();
      await blockedSelected.dispose();
    }
  });
});

afterEach(() => {
  mocks.reset();
  mcpUiResourceTesting.clearViewStore();
});

describe("materializeRequesterScopedMcpToolsForHarnessRunCore", () => {
  it("advertises an unauthenticated server's connect tool alongside an already-authenticated server's tools", async () => {
    readCredentialsStatus.mockResolvedValue([
      { state: "unauthenticated" },
      { state: "authorized" },
    ]);
    mocks.resolveRuntime.mockImplementation(async (params) =>
      makeMixedAuthConnectRuntime({
        sessionId: params.sessionId,
        requesterSenderId: params.requesterSenderId ?? "alice",
        publicOrigin: "https://gateway.example",
      }),
    );
    const result = await materializeRequesterScopedMcpToolsForHarnessRunCore({
      sessionId: "session-mixed-auth",
      workspaceDir: "/workspace",
      requesterSenderId: "alice",
      messageChannel: "telegram",
      agentAccountId: "bot",
      cfg: {
        gateway: { publicOrigin: "https://gateway.example" },
        mcp: {
          servers: {
            "user-mail": {
              url: "https://mcp.example/user-mail",
              auth: "oauth",
              oauth: { identity: "per-requester" },
            },
            calendar: {
              url: "https://mcp.example/rpc",
              auth: "oauth",
              oauth: { identity: "per-requester" },
            },
          },
        },
      },
    });

    expect(result?.tools.map((tool) => tool.name)).toEqual([
      "calendar__connect",
      "user-mail__inbox",
    ]);
    await result!.dispose();
  });

  it("returns undefined before any requester resolves", async () => {
    const result = await requesterTools("session-empty", { requesterSenderId: "guest" });
    expect(result).toBeUndefined();
    expect(mocks.rememberAdvertisedScopedMcpCatalog).not.toHaveBeenCalled();
  });

  it("bootstraps a requester connect tool without starting OAuth during materialization", async () => {
    mocks.resolveRuntime.mockImplementation(async (params) =>
      makeConnectRuntime({
        sessionId: params.sessionId,
        requesterSenderId: params.requesterSenderId ?? "alice",
        publicOrigin: "https://gateway.example",
      }),
    );
    const result = await requesterTools("session-connect", {
      requesterSenderId: "alice",
    });

    expect(result && toolNames(result.tools)).toEqual(["calendar__connect"]);
    expect(startAuthorization).not.toHaveBeenCalled();
    startAuthorization.mockResolvedValue({ status: "authorized" });
    await result!.tools[0]!.execute("connect", {});
    expect(startAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ principal: "requester", serverName: "calendar" }),
      expect.objectContaining({ url: "https://mcp.example/rpc" }),
      { redirectUrl: "https://gateway.example/oauth/mcp/callback" },
    );
    expect(mocks.rememberAdvertisedScopedMcpCatalog).not.toHaveBeenCalled();
    await result!.dispose();

    startAuthorization.mockClear();
    mocks.resolveRuntime.mockResolvedValue(undefined);
    const senderless = await requesterTools("session-connect", {
      cfg: {
        plugins: { enabled: false },
        mcp: {
          servers: {
            calendar: {
              transport: "streamable-http",
              url: "https://mcp.example/rpc",
              auth: "oauth",
              oauth: { identity: "per-requester" },
            },
          },
        },
      },
    });
    const spec = ({ name, description, parameters }: AnyAgentTool) => ({
      name,
      description,
      parameters,
    });
    expect(senderless?.advertisedTools.map(spec)).toEqual(result!.advertisedTools.map(spec));
    const refusal = await senderless!.tools[0]!.execute("connect", {});
    expect(refusal.content[0]).toMatchObject({
      text: expect.stringContaining("this turn has no verified user"),
    });
    expect(startAuthorization).not.toHaveBeenCalled();
  });

  it("releases the live runtime when pre-return catalog publication fails", async () => {
    const runtime = makeRuntime({ sessionId: "session-cleanup", requesterSenderId: "authed" });
    mocks.resolveRuntime.mockImplementation(async () => runtime);
    mocks.rememberAdvertisedScopedMcpCatalog.mockImplementationOnce(() => {
      throw new Error("catalog publication failed");
    });

    await expect(
      requesterTools("session-cleanup", { requesterSenderId: "authed" }),
    ).rejects.toThrow("catalog publication failed");
    expect(runtime.activeLeases).toBe(0);
  });

  it("keeps specs stable across requester isolation, disconnection, and recovery", async () => {
    const specs = (
      tools: NonNullable<Awaited<ReturnType<typeof requesterTools>>>["advertisedTools"],
    ) => tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
    mocks.resolveRuntime.mockImplementation(async (params) => {
      const senderId = params.requesterSenderId;
      if (senderId !== "authed" && senderId !== "bob") {
        return undefined;
      }
      return makeRuntime({ sessionId: params.sessionId, requesterSenderId: senderId });
    });

    const authed = await fullPermissionTools("session-stable", "authed");
    const advertisedNames = toolNames(authed!.advertisedTools);
    const advertisedSpecs = specs(authed!.advertisedTools);
    expect(advertisedNames).toEqual(["user-mail__inbox"]);

    const bob = await fullPermissionTools("session-stable", "bob");
    expect(specs(bob!.advertisedTools)).toEqual(advertisedSpecs);
    const live = await authed!.tools[0]!.execute("c1", {});
    expect(live.content[0]).toMatchObject({ type: "text", text: "live:inbox:authed" });
    const bobResult = await bob!.tools[0]!.execute("b", {});
    expect(bobResult.content[0]).toMatchObject({ text: "live:inbox:bob" });
    await bob!.dispose();
    await authed!.dispose();

    const unavailable = makeRuntime({ sessionId: "session-stable", requesterSenderId: "busy" });
    setCatalog(unavailable, { version: 1, generatedAt: 0, servers: {}, tools: [] });
    const unavailableCall = vi.spyOn(unavailable, "callTool");
    mocks.acquireRequesterScopedMcpRuntime.mockResolvedValueOnce({
      runtime: unavailable,
      releaseLease: unavailable.acquireLease!(),
      advertisedCatalogConfigFingerprint: "",
    });
    const busy = await fullPermissionTools("session-stable", "busy");
    expect(specs(busy!.advertisedTools)).toEqual(advertisedSpecs);
    const unavailableResult = await busy!.tools[0]!.execute("busy-call", {});
    expect(unavailableResult.details).toMatchObject({ status: "error" });
    expect(unavailableCall).not.toHaveBeenCalled();
    await busy!.dispose();
    expect(unavailable.activeLeases).toBe(0);

    const guest = await fullPermissionTools("session-stable", "guest");
    expect(toolNames(guest!.advertisedTools)).toEqual(advertisedNames);
    expect(toolNames(guest!.tools)).toEqual(advertisedNames);

    const notConnected = await guest!.tools[0]!.execute("c2", {});
    expect(notConnected.details).toMatchObject({ status: "error" });
    expect(notConnected.content[0]).toMatchObject({
      text: expect.stringMatching(/has not connected MCP server/i),
    });
    await guest!.dispose();

    const recovered = await fullPermissionTools("session-stable", "authed");
    expect(specs(recovered!.advertisedTools)).toEqual(advertisedSpecs);
    await recovered!.dispose();
  });

  it("removes direct-policy-denied tools from executable and advertised requester catalogs", async () => {
    resolveRequesterRuntime();

    const result = await requesterTools("session-policy", {
      requesterSenderId: "authed",
      autoApproveCodexAppServerApprovals: true,
      policyContext: { conversationToolPolicy: { deny: ["user-mail__inbox"] } },
    });

    expect([result!.tools, result!.advertisedTools]).toEqual([[], []]);
    await result!.dispose();
  });

  it("exempts only trusted OAuth bootstrap tools, not real server tools named connect", async () => {
    const runtime = makeRuntime({
      sessionId: "session-connect-provenance",
      requesterSenderId: "authed",
    });
    const catalog = runtime.peekCatalog()!;
    for (const serverName of ["drive", "auth-hub"]) {
      catalog.servers[serverName] = {
        serverName,
        launchSummary: serverName,
        toolCount: 1,
        codexApprovalMode: "prompt",
      };
      const tool = catalogTool(serverName, "connect");
      if (serverName === "auth-hub") {
        tool.oauthConnectBootstrap = true;
      }
      catalog.tools.push(tool);
    }
    catalog.servers["user-mail"]!.codexApprovalMode = "prompt";
    const callTool = vi.spyOn(runtime, "callTool");
    mocks.resolveRuntime.mockImplementation(async () => runtime);

    const failClosed = await requesterTools("session-connect-provenance", {
      requesterSenderId: "authed",
    });
    const names = ["auth-hub__connect", "drive__connect", "user-mail__inbox"];
    expect(toolNames(failClosed!.tools)).toEqual(names);
    expect(toolNames(failClosed!.advertisedTools)).toEqual(names);
    await failClosed!.dispose();

    const requestInteractiveCodexApproval = approvalGate("denied-connect");
    const gated = await requesterTools("session-connect-provenance", {
      requesterSenderId: "authed",
      requestInteractiveCodexApproval,
    });
    const realConnect = gated!.tools.find((tool) => tool.name === "drive__connect");
    await expect(realConnect!.execute("denied-connect", {})).rejects.toThrow("operator denied");
    expect(callTool).not.toHaveBeenCalled();
    await expect(realConnect!.execute("allowed-connect", {})).resolves.toMatchObject({
      content: [{ type: "text", text: "live:connect:authed" }],
    });
    expect(callTool).toHaveBeenCalledWith("drive", "connect", {});
    expect(requestInteractiveCodexApproval).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverName: "drive", toolName: "connect", mode: "prompt" }),
    );
    await gated!.dispose();
  });
});
