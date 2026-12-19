import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestAdmittedRunContext } from "../agents/admitted-run-context.test-support.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  isAgentToolRunPolicyDenied,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { bindToolPolicyNames } from "../agents/tool-operation-identity.js";
import { isToolOperationAdmitted } from "../agents/tool-operation-scope.js";
import { attachToolAllowlistIntersection } from "../agents/tool-policy.js";
import { createComputerTool } from "../agents/tools/computer-tool.js";
import {
  resolveMcpLoopbackPolicyTools as resolvePolicy,
  resolveMcpLoopbackScopedTools as resolveExact,
} from "./mcp-http.runtime.js";

const resolveGatewayScopedTools = vi.hoisted(() => vi.fn());
const listNodes = vi.hoisted(() => vi.fn());
const gatewayContextMock = vi.hoisted(() => ({ value: undefined as object | undefined }));
const sessionRowProjectionMock = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("../agents/tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/gateway.js")>()),
  callGatewayTool: async (
    method: string,
    _opts: unknown,
    _args: unknown,
    options: { signal?: AbortSignal },
  ) => {
    if (method === "node.list") {
      return { nodes: await listNodes(options.signal) };
    }
    if (method === "computer.status") {
      return { configured: false, available: false };
    }
    throw new Error(`Unexpected Gateway method: ${method}`);
  },
}));

vi.mock("./tool-resolution.js", () => ({
  resolveGatewayScopedTools,
}));

vi.mock("../agents/tools/in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/in-process-gateway.js")>()),
  getInProcessGatewayToolContext: () => gatewayContextMock.value,
}));

vi.mock("./session-row-projection-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-row-projection-access.js")>()),
  getSessionRowProjection: () => sessionRowProjectionMock.value,
}));

function scopedToolFixture(names: string[]) {
  return { agentId: "main", tools: names.map((name) => ({ name, description: `${name} tool` })) };
}

const toolNames = (resolved: { tools: { name?: string }[] }) =>
  resolved.tools.map((tool) => tool.name);

function computerNode(nodeId: string, actions: string[]) {
  return {
    nodeId,
    connected: true,
    commands: ["screen.snapshot", "computer.act"],
    computerUse: {
      contractVersion: 2,
      provider: { id: "cua-driver", label: "CUA Driver", generation: `${nodeId}-generation` },
      actions,
      targets: ["screen", "window"],
      deliveryModes: ["foreground"],
      observations: ["image", "accessibility"],
      features: { recording: false, agentCursor: false, multiDisplay: false },
    },
  };
}

function readComputerActions(
  resolved: Awaited<ReturnType<typeof resolveExact>>,
): string[] | undefined {
  const computer = resolved.toolSchema.find((tool) => tool.name === "computer");
  expect(computer).toBeDefined();
  return (computer?.inputSchema.properties as { action?: { enum?: string[] } } | undefined)?.action
    ?.enum;
}

type ScopeParams = Parameters<typeof resolveExact>[0];

function scopeParams({
  cfg = {},
  ...context
}: Partial<ScopeParams["context"] & Pick<ScopeParams, "cfg">> = {}): ScopeParams {
  return {
    cfg,
    context: { sessionKey: "agent:main:recall", senderIsOwner: false, ...context },
  };
}

beforeEach(() => {
  listNodes.mockReset().mockResolvedValue([]);
  gatewayContextMock.value = undefined;
  sessionRowProjectionMock.value = undefined;
  resolveGatewayScopedTools
    .mockReset()
    .mockReturnValue(scopedToolFixture(["memory_search", "memory_get", "message", "cron"]));
});

describe("resolveMcpLoopbackScopedTools", () => {
  it("skips plugin setup when a runtime policy intersection includes an empty list", async () => {
    const toolsAllow = attachToolAllowlistIntersection([], [["read"], []]);
    await resolvePolicy(scopeParams({ toolsAllow }));
    expect(resolveGatewayScopedTools.mock.lastCall?.[0].disablePluginTools).toBe(true);
  });

  it("mediates an explicit wildcard policy while an omitted cap keeps native coding ownership", async () => {
    resolveGatewayScopedTools.mockReturnValue(scopedToolFixture(["read", "exec", "message"]));

    await resolvePolicy(scopeParams({ toolsAllow: ["*"] }));
    const wildcard = resolveGatewayScopedTools.mock.calls.at(-1)?.[0];
    expect(new Set(wildcard?.mediatedToolNames)).toContain("read");
    expect(new Set(wildcard?.mediatedToolNames)).toContain("exec");
    expect(new Set(wildcard?.excludeToolNames)).not.toContain("read");

    await resolvePolicy(scopeParams({}));
    const uncapped = resolveGatewayScopedTools.mock.calls.at(-1)?.[0];
    expect(new Set(uncapped?.mediatedToolNames)).toEqual(new Set());
    expect(new Set(uncapped?.excludeToolNames)).toContain("read");
  });

  it("never lists a tool the grant excludes, even a granted host-owned one", async () => {
    await resolvePolicy(
      scopeParams({ toolsAllow: ["*"], excludedToolNames: ["sessions_yield", "exec"] }),
    );
    const excluded = new Set(resolveGatewayScopedTools.mock.calls.at(-1)?.[0]?.excludeToolNames);
    expect(excluded).toContain("sessions_yield");
    expect(excluded).toContain("exec");
    expect(excluded).not.toContain("read");
  });

  it.each([
    { mode: "exact", allow: [" Write ", "bash"], expected: ["write"] },
    { mode: "policy", allow: ["write", "bash"], expected: ["write", "apply_patch", "exec"] },
    { mode: "policy", allow: [] as string[], expected: [] },
  ])(
    "resolves $mode names without confusing grants and policy: $allow",
    async ({ mode, allow, expected }) => {
      const exact = mode === "exact";
      resolveGatewayScopedTools.mockReturnValue(
        scopedToolFixture(["read", "write", "apply_patch", "exec", "message"]),
      );
      const resolve = exact ? resolveExact : resolvePolicy;
      const scoped = await resolve(
        scopeParams({ toolsAllow: allow, nodeExecAllowed: exact || undefined }),
      );
      expect(toolNames(scoped)).toEqual(expected);
    },
  );
});

describe("MCP loopback grant tools", () => {
  it("binds node exec to the current node display names", async () => {
    const params = scopeParams({ nodeExecAllowed: true, execOverrides: { node: "shared-name" } });
    resolveGatewayScopedTools.mockImplementation(({ nodeExecAvailable, execOverrides }) =>
      scopedToolFixture(nodeExecAvailable(execOverrides.node) ? ["exec"] : []),
    );
    for (const eligibleMatches of [false, true, false]) {
      listNodes.mockResolvedValue(
        ["phone", "worker"].map((nodeId) => ({
          nodeId,
          displayName: eligibleMatches === (nodeId === "worker") ? "shared-name" : "other-name",
          connected: true,
          commands: nodeId === "worker" ? ["system.run"] : [],
        })),
      );
      const scoped = await resolveExact(params);
      expect(toolNames(scoped)).toEqual(eligibleMatches ? ["exec"] : []);
    }
  });

  it("resolves each grant allowlist on its own", async () => {
    const cfg = {};

    const unrestricted = await resolveExact(scopeParams({ cfg }));
    const restricted = await resolveExact(scopeParams({ cfg, toolsAllow: ["memory_search"] }));
    const denied = await resolveExact(scopeParams({ cfg, toolsAllow: [] }));

    expect(toolNames(unrestricted)).toEqual(["memory_search", "memory_get", "message", "cron"]);
    expect(toolNames(restricted)).toEqual(["memory_search"]);
    expect(denied.tools).toEqual([]);
    expect(resolveGatewayScopedTools).toHaveBeenCalledTimes(3);

    const duplicate = await resolveExact(
      scopeParams({ cfg, toolsAllow: ["memory_search", "memory_search"] }),
    );
    expect(toolNames(duplicate)).toEqual(["memory_search"]);
  });

  it("lists one tool set for every grant of a session and refuses what a grant omits", async () => {
    const cfg = {};
    const admittedRunContext = createTestAdmittedRunContext("run-session-grants");
    const fixture = scopedToolFixture(["memory_search", "exec"]);
    const offline = gateAgentToolExecution(createComputerTool(), "Unavailable on this turn");
    resolveGatewayScopedTools.mockReturnValue({ ...fixture, tools: [...fixture.tools, offline] });
    const unrestricted = await resolveExact({ ...scopeParams({ cfg }), admittedRunContext });
    const restricted = await resolveExact({
      ...scopeParams({ cfg, toolsAllow: ["memory_search", "bash"] }),
      admittedRunContext,
    });

    expect(toolNames(restricted)).toEqual(toolNames(unrestricted));
    expect(restricted.toolSchema.map((tool) => tool.name)).toEqual(
      unrestricted.toolSchema.map((tool) => tool.name),
    );
    expect(
      restricted.tools
        .filter((tool) => isAgentToolExecutionAvailable(tool))
        .map((tool) => tool.name),
    ).toEqual(["memory_search"]);
    expect(
      restricted.tools.filter((tool) => isAgentToolRunPolicyDenied(tool)).map((tool) => tool.name),
    ).toEqual(toolNames(unrestricted).filter((name) => name !== "memory_search"));
    expect(unrestricted.tools.filter(isAgentToolRunPolicyDenied)).toEqual([]);
  });

  it("carries only a grant's allowed tools into automation authority", async () => {
    const captured: ReadonlySet<string>[] = [];
    resolveGatewayScopedTools.mockImplementation(() => ({
      ...scopedToolFixture(["automations", "web_fetch"]),
      captureFinalToolAllowlists: (names: ReadonlySet<string>) => captured.push(names),
    }));
    const resolved = await resolveExact({
      ...scopeParams({ cfg: {}, toolsAllow: ["automations"] }),
      admittedRunContext: createTestAdmittedRunContext("run-automation-carry"),
    });
    expect(toolNames(resolved)).toEqual(["automations", "web_fetch"]);
    expect(captured.map((names) => Array.from(names))).toEqual([["automations"]]);
  });

  it.each([resolveExact, resolvePolicy])(
    "executes and passes on only the granted operation",
    async (resolve) => {
      const history = bindToolPolicyNames(
        {
          name: "knowledge_history",
          execute: async () => ({
            details: {
              list: isToolOperationAdmitted("list"),
              read: isToolOperationAdmitted("read_revision"),
            },
          }),
        },
        ["list", "read_revision"],
      );
      const capture = vi.fn();
      resolveGatewayScopedTools.mockReturnValue({
        tools: [history],
        captureFinalToolAllowlists: capture,
      });
      const { tools } = await resolve({
        ...scopeParams({ toolsAllow: ["list"] }),
        admittedRunContext: createTestAdmittedRunContext("partial-grant"),
      });
      expect(await tools[0]!.execute("list", {})).toMatchObject({
        details: { list: true, read: false },
      });
      expect(capture).toHaveBeenCalledWith(new Set(["list"]));
    },
  );

  it("refuses a partly callable tool the grant omits", async () => {
    const scopedRead = vi.fn(async () => ({ content: [], details: { read: true } }));
    resolveGatewayScopedTools.mockImplementation(() => {
      const fixture = scopedToolFixture(["automations", "exec"]);
      markAgentToolExecutionUnavailable(Object.assign(fixture.tools[0]!, { execute: scopedRead }));
      return fixture;
    });
    const resolved = await resolveExact({
      ...scopeParams({ cfg: {}, toolsAllow: ["exec"] }),
      admittedRunContext: createTestAdmittedRunContext("run-scoped-read-grant"),
    });
    const automations = resolved.tools.find((tool) => tool.name === "automations")!;
    expect(await automations.execute("call", { action: "list" })).toMatchObject({
      details: { gated: true },
    });
    expect(scopedRead).not.toHaveBeenCalled();
  });
});

describe("MCP loopback Computer Use schema", () => {
  beforeEach(() => {
    resolveGatewayScopedTools.mockImplementation(({ cfg, pairedNodeComputerUse }) => {
      const computerDenied = cfg.tools?.deny?.includes("computer");
      return {
        agentId: "main",
        tools: computerDenied ? [] : [createComputerTool({ pairedNodeComputerUse })],
      };
    });
  });

  it("keeps a refused computer listed without discovering paired nodes", async () => {
    const source = createComputerTool();
    const refused = markAgentToolExecutionUnavailable(
      copyAgentToolMetadata(source, gateAgentToolExecution(source, "Unavailable on this turn")),
    );
    resolveGatewayScopedTools.mockReturnValue({ agentId: "main", tools: [refused] });
    const resolved = await resolveExact(
      scopeParams({
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        modelHasVision: true,
      }),
    );
    expect(resolved.toolSchema.some((tool) => tool.name === "computer")).toBe(true);
    expect(listNodes).not.toHaveBeenCalled();
  });

  it.each([
    { boundary: "grant", toolsAllow: ["memory_search"] },
    { boundary: "configured policy", cfg: { tools: { deny: ["computer"] } } },
  ])(
    "does not query node inventory when $boundary excludes computer",
    async ({ boundary: _boundary, ...policy }) => {
      listNodes.mockImplementation(() => {
        throw new Error("node inventory must not be queried");
      });

      const resolved = await resolveExact(
        scopeParams({
          ...policy,
          sessionKey: "agent:main:main",
          senderIsOwner: true,
          modelHasVision: true,
        }),
      );

      expect(resolved.toolSchema.some((tool) => tool.name === "computer")).toBe(false);
      expect(listNodes).not.toHaveBeenCalled();
    },
  );

  it("keeps the paired computer tool across portal session-fact rebuilds", async () => {
    gatewayContextMock.value = {};
    sessionRowProjectionMock.value = {
      sharingRevision: {},
      capture: () => ({ generation: 1, databaseFactsRevision: 1 }),
      withPreparedExactRows: async (_select: unknown, consume: (read: unknown) => unknown) =>
        consume({}),
    };
    listNodes.mockResolvedValue([computerNode("mac-portal", ["screenshot"])]);
    let buildCount = 0;
    resolveGatewayScopedTools.mockImplementation(() => {
      const build = ++buildCount;
      return {
        agentId: "main",
        tools: [
          {
            name: "computer",
            description: `computer build ${build}`,
            execute: async () => ({ content: [{ type: "text", text: `build-${build}` }] }),
          },
        ],
      };
    });
    const params = {
      ...scopeParams({
        sessionKey: "agent:main:portal-computer",
        senderIsOwner: false,
        sessionId: "portal-session",
        modelHasVision: true,
      }),
      cfg: {},
    };

    const first = await resolveExact(params);
    expect(first.sessionFacts).toBeDefined();
    expect(first.reusable).toBe(false);
    expect(first.pairedComputerUseAvailabilityKey).toBeDefined();
    const second = await resolveExact({ ...params, reuseTools: first });

    expect(buildCount).toBeGreaterThan(1);
    expect(second.tools.find((tool) => tool.name === "computer")).toBe(
      first.tools.find((tool) => tool.name === "computer"),
    );
  });

  it("unions approved actions across distinct paired node identities", async () => {
    const scope = scopeParams({
      cfg: { tools: { allow: ["computer"] } },
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      modelHasVision: true,
    });
    listNodes.mockResolvedValue([
      computerNode("headless-windows-node", ["screenshot", "list_windows"]),
    ]);
    expect(readComputerActions(await resolveExact(scope))).not.toContain("launch_app");

    listNodes.mockResolvedValue([
      computerNode("headless-windows-node", ["screenshot", "list_windows"]),
      computerNode("windows-companion-node", ["screenshot", "launch_app"]),
    ]);
    const resolved = await resolveExact(scope);

    expect(readComputerActions(resolved)).toEqual(
      expect.arrayContaining(["screenshot", "list_windows", "launch_app", "wait"]),
    );
    expect(listNodes).toHaveBeenCalledTimes(2);
  });
});
