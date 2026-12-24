import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import type { createOpenClawCodingToolsInternalAsync } from "../agents/agent-tools.async.js";
import { prepareCliMcpGrant } from "../agents/cli-runner/prepare-mcp.js";
import type { createLazyExecTool } from "../agents/lazy-exec-tool.js";
import type { createOpenClawTools } from "../agents/openclaw-tools.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

type CreateOpenClawToolsArg = Parameters<typeof createOpenClawTools>[0];
type CreateOpenClawCodingToolsArg = Parameters<typeof createOpenClawCodingToolsInternalAsync>[0];
type LazyExecToolDefaults = Parameters<typeof createLazyExecTool>[0];
type LazyExecToolPresentation = Parameters<typeof createLazyExecTool>[1];

const { makeTool, createTools, codingTools, createExec, getChannelPlugin } = vi.hoisted(() => {
  function buildTool(name: string) {
    return {
      name,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} },
      execute: vi.fn(),
    };
  }
  const execTool = vi.fn(
    (_defaults: LazyExecToolDefaults, presentation?: LazyExecToolPresentation) => ({
      ...buildTool("exec"),
      description: presentation?.description ?? "exec tool",
      parameters: presentation?.parameters ?? { type: "object", properties: {} },
    }),
  );
  return {
    makeTool: buildTool,
    createExec: execTool,
    getChannelPlugin: vi.fn(),
    codingTools: vi.fn((_args: CreateOpenClawCodingToolsArg): ReturnType<typeof buildTool>[] => []),
    createTools: vi.fn((_args: CreateOpenClawToolsArg) =>
      ["read", "sessions_spawn", "automations", "gateway", "nodes"].map(buildTool),
    ),
  };
});

// mock-isolation: Scope fixture Gateway tools without constructing plugin or channel integrations.
vi.mock("../agents/openclaw-tools.js", () => ({
  createOpenClawToolsAsync: async (...args: Parameters<typeof createTools>) => createTools(...args),
}));

// mock-isolation: Filter synthetic mediated tools without filesystem or exec initialization.
vi.mock("../agents/agent-tools.async.js", () => ({
  createOpenClawCodingToolsInternalAsync: async (...args: Parameters<typeof codingTools>) =>
    codingTools(...args),
}));

vi.mock("../channels/plugins/index.js", () => ({
  getLoadedChannelPlugin: getChannelPlugin,
}));

vi.mock("../agents/lazy-exec-tool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/lazy-exec-tool.js")>()),
  createLazyExecTool: createExec,
  resolveExecToolConfig: vi.fn(() => ({})),
}));

import * as gatewayRequesterPolicy from "./tool-resolution-authority.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

type ToolOverrides = Partial<Parameters<typeof resolveGatewayScopedTools>[0]>;
const toolNames = (result: { tools: { name: string }[] }) => result.tools.map(({ name }) => name);

async function resolveTools(overrides: ToolOverrides) {
  return await resolveGatewayScopedTools({
    cfg: {},
    sessionKey: "agent:main:direct:test",
    surface: "loopback",
    ...overrides,
  });
}

describe("resolveGatewayScopedTools excludeToolNames", () => {
  beforeEach(() => {
    createTools.mockClear();
    createExec.mockClear();
    codingTools.mockReset();
    codingTools.mockReturnValue([]);
    getChannelPlugin.mockReset();
  });

  function mockTools(...names: string[]) {
    createTools.mockReturnValueOnce(names.map(makeTool));
  }

  function readCreateToolsArgs(index = 0) {
    const args = createTools.mock.calls[index]?.[0];
    if (!args) {
      throw new Error("expected createOpenClawTools args");
    }
    return args;
  }

  async function resolveNodeExecTools(overrides: ToolOverrides) {
    return await resolveTools({
      senderIsOwner: true,
      includeNodeExecTool: true,
      nodeExecAvailable: () => true,
      ...overrides,
    });
  }

  async function expectNoNodeExec(overrides: ToolOverrides) {
    expect(toolNames(await resolveNodeExecTools(overrides))).not.toContain("exec");
    expect(createExec).not.toHaveBeenCalled();
  }

  it.each([
    [["read"], true],
    [["automations"], false],
    [["cron"], false],
    [["auto*"], false],
    [["*"], false],
  ] as const)("preserves explicit child deny policy %j (available=%s)", async (deny, available) => {
    mockTools("automations");
    const sessionKey = "agent:main:subagent:child";
    const admission = prepareSystemAgentRunAdmission({}, "personal-deny-test", "main", "test");
    try {
      const result = await resolveTools({
        cfg: { tools: { allow: ["automations"], subagents: { tools: { deny: [...deny] } } } },
        sessionKey,
        senderIsOwner: false,
        admittedRunContext: await admission.admit("embedded"),
        isGrantCurrent: () => true,
        personalReminder: {
          profileId: "human",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "parent",
          accountId: "default",
          to: "group",
          threadId: "topic",
        },
      });
      expect(toolNames(result).includes("automations")).toBe(available);
    } finally {
      admission.close();
    }
  });

  it("passes the live reminder fact to the policy owner without editing its returned deny", async () => {
    mockTools("automations");
    const resolvePolicy = gatewayRequesterPolicy.resolveGatewayRequesterToolPolicies;
    const policySpy = vi
      .spyOn(gatewayRequesterPolicy, "resolveGatewayRequesterToolPolicies")
      .mockImplementationOnce(async (...args) => {
        const policy = await resolvePolicy(...args);
        // A completed policy may deny for a reason other than the built-in default.
        return {
          ...policy,
          subagentPolicy: {
            ...policy.subagentPolicy,
            deny: [...(policy.subagentPolicy?.deny ?? []), "automations"],
          },
        };
      });
    const admission = prepareSystemAgentRunAdmission(
      {},
      "personal-policy-owner-test",
      "main",
      "test",
    );
    try {
      const result = await resolveTools({
        cfg: { tools: { allow: ["automations"] } },
        sessionKey: "agent:main:subagent:child",
        senderIsOwner: false,
        admittedRunContext: await admission.admit("embedded"),
        isGrantCurrent: () => true,
        personalReminder: {
          profileId: "human",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "parent",
          accountId: "default",
          to: "group",
          threadId: "topic",
        },
      });
      expect(policySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ livePersonalReminder: true }),
      );
      expect(toolNames(result)).not.toContain("automations");
    } finally {
      policySpy.mockRestore();
      admission.close();
    }
  });

  it("does not grant loopback reminder tools without a live grant guard", async () => {
    mockTools("automations");
    const admission = prepareSystemAgentRunAdmission({}, "personal-no-live-grant", "main", "test");
    try {
      const result = await resolveTools({
        cfg: { tools: { allow: ["automations"] } },
        sessionKey: "agent:main:subagent:child",
        senderIsOwner: false,
        admittedRunContext: await admission.admit("embedded"),
        personalReminder: {
          profileId: "human",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "parent",
          accountId: "default",
          to: "group",
          threadId: "topic",
        },
      });
      expect(toolNames(result)).not.toContain("automations");
      expect(readCreateToolsArgs().personalReminder).toBeUndefined();
    } finally {
      admission.close();
    }
  });

  it("passes immutable source-reply authority into message-tool construction", async () => {
    await resolveTools({
      sessionKey: "agent:main:telegram:group:chat123",
      messageProvider: "telegram",
      currentChannelId: "telegram:chat123",
      sourceReplyDeliveryMode: "message_tool_only",
      sourceReplyOnly: true,
    });

    expect(readCreateToolsArgs().sourceReplyOnly).toBe(true);
  });

  it("rejects loopback tool construction after the scheduled owner account is removed", async () => {
    const resolveToolPolicy = vi.fn(() => ({ allow: ["read"] }));
    getChannelPlugin.mockReturnValue({
      config: {
        listAccountIds: (cfg: OpenClawConfig) => Object.keys(cfg.channels?.discord?.accounts ?? {}),
      },
      groups: { resolveToolPolicy },
    });
    const scheduledToolPolicy = {
      version: 1 as const,
      mode: "account" as const,
      ownerSessionKey: "agent:main:discord:group:ops",
      ownerAccountId: "creator",
    };
    const resolveForAccounts = async (accounts: string[]) =>
      await resolveTools({
        cfg: {
          channels: { discord: { accounts: Object.fromEntries(accounts.map((id) => [id, {}])) } },
        },
        sessionKey: "agent:main:cron:run-1",
        runtimePolicySessionKey: "agent:main:cron:run-1",
        accountId: "delivery",
        scheduledToolPolicy,
      });
    expect(toolNames(await resolveForAccounts(["creator", "delivery"]))).toEqual(["read"]);
    createTools.mockClear();
    await expect(resolveForAccounts(["delivery"])).rejects.toThrow(
      'Scheduled account "creator" is unavailable',
    );
    expect(createTools).not.toHaveBeenCalled();
    expect(resolveToolPolicy).toHaveBeenCalledTimes(1);
    expect(resolveToolPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "creator",
        groupId: "ops",
      }),
    );
  });

  it("does not fall back when policy removes a mediated coding tool", async () => {
    mockTools("write", "automations");

    const result = await resolveTools({
      sessionKey: "agent:main:cron:run-1",
      mediatedToolNames: ["write"],
      excludeToolNames: ["read", "edit", "apply_patch", "exec", "process"],
    });

    expect(toolNames(result)).toEqual(["automations"]);
  });

  it.each([true, undefined] as const)(
    "hands the MCP grant's wake steering eligibility (%s) to mediated exec construction",
    async (sessionEventSteerEligible) => {
      await resolveTools({
        senderIsOwner: true,
        mediatedToolNames: ["exec"],
        ...(sessionEventSteerEligible ? { sessionEventSteerEligible } : {}),
      });

      expect(codingTools).toHaveBeenCalled();
      for (const [options] of codingTools.mock.calls) {
        expect(options?.sessionEventSteerEligible).toBe(sessionEventSteerEligible);
      }
    },
  );

  it.each([true, undefined] as const)(
    "hands the MCP grant's prompt narrowing (%s) to mediated exec construction",
    async (sessionEventSteerNarrowed) => {
      await resolveTools({
        senderIsOwner: true,
        mediatedToolNames: ["exec"],
        ...(sessionEventSteerNarrowed ? { sessionEventSteerNarrowed } : {}),
      });

      expect(codingTools).toHaveBeenCalled();
      for (const [options] of codingTools.mock.calls) {
        expect(options?.sessionEventSteerNarrowed?.()).toBe(sessionEventSteerNarrowed);
      }
    },
  );

  it("keeps owner-only core tools visible only for owner loopback callers", async () => {
    const names = ["read", "sessions_spawn", "automations", "gateway", "plugins", "nodes"];
    createTools.mockReturnValueOnce(names.map(makeTool)).mockReturnValueOnce(names.map(makeTool));
    const cfg = { gateway: { tools: { allow: ["gateway", "plugins"] } } };
    const ownerResult = await resolveTools({ cfg, senderIsOwner: true });
    const nonOwnerResult = await resolveTools({ cfg, senderIsOwner: false });
    expect(toolNames(ownerResult)).toEqual(names);
    expect(toolNames(nonOwnerResult)).toEqual(["read", "sessions_spawn"]);
    const args = readCreateToolsArgs(1);
    const denied = [
      "automations",
      "gateway",
      "plugins",
      "screen",
      "terminal",
      "portal",
      "conversations_list",
      "conversations_send",
      "conversations_turn",
      "nodes",
      "computer",
      "mobile_ui",
      "openclaw",
      "intent",
      "session_project",
      "sessions",
    ];
    expect([args.pluginToolDenylist, args.inheritedToolDenylist]).toEqual([denied, denied]);
  });

  it.each([
    ["loopback", undefined, "missing", false, false],
    ["loopback", false, "live", false, true],
    ["loopback", false, "retired", false, true],
    ["loopback", false, "live", true, false],
    ["http", false, "live", false, false],
    ["http", true, "missing", false, true],
  ] as const)(
    "keeps assignment scoped to %s owner=%s authority=%s deny=%s available=%s",
    async (surface, senderIsOwner, authority, denied, available) => {
      const admission = prepareSystemAgentRunAdmission({}, "assignment-scope", "main", "test");
      try {
        const admittedRunContext =
          authority === "missing" ? undefined : await admission.admit("gateway");
        if (authority === "retired") {
          admission.close();
        }
        const sessions = makeTool("sessions");
        createTools.mockReturnValueOnce([sessions]);
        const result = await resolveTools({
          cfg: {
            gateway: { tools: { allow: ["sessions"] } },
            ...(denied ? { tools: { deny: ["sessions"] } } : {}),
          },
          sessionKey: "agent:main:main",
          surface,
          senderIsOwner,
          admittedRunContext,
        });
        expect(result.tools.some((tool) => tool.name === "sessions")).toBe(available);
        if (authority === "retired") {
          await expect(result.tools[0]?.execute("retired-assignment", {})).resolves.toMatchObject({
            content: [
              {
                type: "text",
                text: "OpenClaw did not run sessions. It needs the Gateway owner's authority, and this turn does not run with it. Ask the Gateway owner to do it. Do not retry sessions.",
              },
            ],
          });
          expect(sessions.execute).not.toHaveBeenCalled();
        }
        expect(readCreateToolsArgs().senderIsOwner).toBe(senderIsOwner);
      } finally {
        admission.close();
      }
    },
  );

  it.each([
    ["event", "internal_system", "cron", true],
    ["user", "internal_system", "cron", false],
    ["event", "internal_system", "exec", true],
    ["event", "internal_system", "cron_failure_repair", true],
    ["event", "inter_session", "cron", false],
    [undefined, undefined, undefined, false],
  ] as const)(
    "serves CLI automation reads on a trigger=%s %s/%s non-owner turn: %s",
    async (trigger, kind, sourceTool, readsServed) => {
      const admission = prepareSystemAgentRunAdmission({}, "system-notice", "main", "test");
      try {
        const automations = makeTool("automations");
        const gateway = makeTool("gateway");
        createTools.mockReturnValueOnce([automations, gateway]);
        const result = await resolveTools({
          cfg: { gateway: { tools: { allow: ["automations", "gateway"] } } },
          sessionKey: "agent:main:telegram:group:chat123",
          senderIsOwner: false,
          admittedRunContext: await admission.admit("gateway"),
          ...(trigger ? { trigger } : {}),
          ...(kind ? { inputProvenance: { kind, sourceTool } } : {}),
        });
        const run = (name: string, args: object) =>
          result.tools.find((tool) => tool.name === name)?.execute(`call-${name}`, args);

        await run("automations", { action: "runs", jobId: "job-1" });
        expect(automations.execute).toHaveBeenCalledTimes(readsServed ? 1 : 0);
        await expect(
          run("automations", { action: "update", jobId: "job-1" }),
        ).resolves.toMatchObject({ details: { gated: true } });
        await expect(run("gateway", { action: "config.get" })).resolves.toMatchObject({
          details: { gated: true },
        });
        expect(automations.execute).toHaveBeenCalledTimes(readsServed ? 1 : 0);
        expect(gateway.execute).not.toHaveBeenCalled();
      } finally {
        admission.close();
      }
    },
  );

  it("keeps real gateway deny policy inheritable while excluding native dedup tools", async () => {
    const result = await resolveNodeExecTools({
      cfg: { gateway: { tools: { deny: ["exec"] } } },
      excludeToolNames: ["read", "apply_patch"],
    });
    expect(toolNames(result)).toEqual(["sessions_spawn", "automations", "gateway", "nodes"]);
    const args = readCreateToolsArgs();
    expect([args.pluginToolDenylist, args.inheritedToolDenylist]).toEqual([["exec"], ["exec"]]);
  });

  it.each([false, true])(
    "gates node exec with the runtime policy agent binding: %s",
    async (available) => {
      const result = await resolveTools({
        cfg: {
          agents: {
            entries: {
              main: { tools: { exec: { node: "outer-node" } } },
              worker: { tools: { exec: { node: "worker-node" } } },
            },
          },
        },
        runtimePolicySessionKey: "agent:worker:direct:test",
        runtimePolicyAgentId: "worker",
        senderIsOwner: true,
        includeNodeExecTool: true,
        nodeExecAvailable: (node) => available && node === "worker-node",
      });
      expect(result.tools.some((tool) => tool.name === "exec")).toBe(available);
    },
  );

  it("adds a synchronous node-forced exec tool to allowed owner loopback scopes", async () => {
    mockTools("read", "exec", "nodes");
    const elevated = {
      enabled: true,
      allowed: true,
      defaultLevel: "ask",
      fullAccessAvailable: false,
      fullAccessBlockedReason: "runtime",
    } as const;
    const result = await resolveNodeExecTools({ bashElevated: elevated });

    expect(toolNames(result).filter((name) => name === "exec")).toEqual(["exec"]);
    expect(createExec).toHaveBeenCalledOnce();
    expect(createExec.mock.calls[0]?.[0]).toMatchObject({
      host: "node",
      allowBackground: false,
      elevated,
    });
    const presentation = createExec.mock.calls[0]?.[1];
    expect(presentation?.description).toContain("node-only");
    expect(presentation?.parameters).toHaveProperty("properties.host.enum", ["node"]);
  });

  it.each([
    ["anthropic", "deny"],
    ["anthropic/selected-model", "deny"],
    ["anthropic/another-model", "full"],
    ["another-provider", "full"],
  ] as const)("applies the %s model ceiling to node exec", async (selector, security) => {
    await resolveNodeExecTools({
      cfg: {
        tools: {
          exec: { mode: "full" },
          byProvider: { [selector]: { exec: { mode: "deny" } } },
        },
      },
      modelProvider: "anthropic",
      modelId: "selected-model",
    });
    expect(createExec.mock.calls[0]?.[0]).toMatchObject({ host: "node", security, ask: "off" });
  });

  it("caps full overrides with both global and runtime-policy-agent ceilings", async () => {
    await resolveNodeExecTools({
      cfg: {
        tools: { byProvider: { anthropic: { exec: { mode: "auto" } } } },
        agents: {
          entries: {
            main: { tools: { byProvider: { anthropic: { exec: { mode: "full" } } } } },
            worker: { tools: { byProvider: { anthropic: { exec: { mode: "deny" } } } } },
          },
        },
      },
      runtimePolicySessionKey: "agent:worker:direct:test",
      runtimePolicyAgentId: "worker",
      execSession: { permissionMode: "full" },
      execOverrides: { mode: "full" },
      modelProvider: "anthropic",
      modelId: "selected-model",
    });
    expect(createExec.mock.calls[0]?.[0]).toMatchObject({
      host: "node",
      agentId: "worker",
      mode: "deny",
      security: "deny",
      ask: "off",
    });
  });

  it.each([
    ["full", "ask", "ask", "allowlist", "on-miss"],
    ["full", "auto", "auto", "allowlist", "on-miss"],
    ["full", "allowlist", "allowlist", "allowlist", "off"],
    ["full", "full", "full", "full", "off"],
    ["ask", "auto", "ask", "allowlist", "on-miss"],
    ["auto", "ask", "ask", "allowlist", "on-miss"],
    ["allowlist", "auto", "allowlist", "allowlist", "off"],
  ] as const)("preserves node exec %s under %s", async (base, ceiling, mode, security, ask) => {
    await resolveNodeExecTools({
      cfg: {
        tools: { exec: { mode: base }, byProvider: { anthropic: { exec: { mode: ceiling } } } },
      },
      modelProvider: "anthropic",
      modelId: "selected-model",
    });
    expect(createExec.mock.calls[0]?.[0]).toMatchObject({ mode, security, ask });
  });

  it.each([
    ["always", "auto", "allowlist"],
    ["on-miss", "full", "full"],
  ] as const)("retains exact node exec ask=%s under %s", async (ask, ceiling, security) => {
    await resolveNodeExecTools({
      cfg: {
        tools: {
          exec: { security: "full", ask },
          byProvider: { anthropic: { exec: { mode: ceiling } } },
        },
      },
      modelProvider: "anthropic",
      modelId: "selected-model",
    });
    expect(createExec.mock.calls[0]?.[0]).toMatchObject({ mode: undefined, security, ask });
  });

  it.each<ToolOverrides>([
    { execSession: { execHost: "gateway" } },
    { execSession: { execHost: "node" }, execOverrides: { host: "gateway" } },
    { cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } },
    { surface: "http" },
  ])("omits exec when host or surface policy forbids it: %j", async (overrides) => {
    mockTools("read", "exec", "nodes");
    await expectNoNodeExec(overrides);
  });

  it("uses the runtime policy key for non-main sandbox classification", async () => {
    await expectNoNodeExec({
      cfg: {
        agents: { defaults: { sandbox: { mode: "non-main" } } },
      },
      sessionKey: "agent:main:main",
      runtimePolicySessionKey: "agent:main:discord:default:direct:peer-42",
      agentId: "main",
    });
  });

  it("filters node exec through immutable sender-scoped policy", async () => {
    const result = await resolveNodeExecTools({
      cfg: {
        tools: {
          toolsBySender: {
            "id:blocked-sender": { deny: ["exec"] },
          },
        },
      },
      sessionKey: "agent:main:discord:channel:dev",
      senderIsOwner: false,
      messageProvider: "discord",
      channelContext: { sender: { id: "blocked-sender" } },
    });

    expect(toolNames(result)).not.toContain("exec");
    expect(readCreateToolsArgs().pluginToolDenylist).toContain("exec");
  });

  it("filters node exec through plugin group policy bound to group labels", async () => {
    const resolveToolPolicy = vi.fn(
      (params: { groupChannel?: string | null; groupSpace?: string | null }) =>
        params.groupChannel === "ops" && params.groupSpace === "guild-blocked"
          ? { deny: ["exec"] }
          : undefined,
    );
    getChannelPlugin.mockReturnValue({
      groups: { resolveToolPolicy },
    });

    const result = await resolveNodeExecTools({
      sessionKey: "agent:main:direct:child",
      spawnedBy: "agent:main:discord:channel:bound",
      groupId: "bound",
      groupChannel: "ops",
      groupSpace: "guild-blocked",
      senderIsOwner: false,
      messageProvider: "discord",
    });

    expect(resolveToolPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: "bound",
        groupChannel: "ops",
        groupSpace: "guild-blocked",
      }),
    );
    expect(toolNames(result)).not.toContain("exec");
    expect(readCreateToolsArgs().pluginToolDenylist).toContain("exec");
  });

  const wildcardExecDeny = { tools: { toolsBySender: { "*": { deny: ["exec"] } } } };

  const internalOrigin = { sessionKey: "agent:main:main", operatorProfileId: "owner" };
  const externalOrigin = {
    sessionKey: "agent:main:discord:channel:dev",
    operatorProfileId: "owner",
    messageProvider: "discord",
  };
  it.each<[string, ToolOverrides, boolean]>([
    [
      "external-channel owner",
      { sessionKey: externalOrigin.sessionKey, messageProvider: "discord" },
      false,
    ],
    ["WebChat owner", { messageProvider: "webchat" }, true],
    ["preserved internal owner", { requesterOrigin: internalOrigin }, true],
    [
      "internal owner to external route",
      { requesterOrigin: internalOrigin, messageProvider: "discord" },
      true,
    ],
    [
      "external owner to internal route",
      { requesterOrigin: externalOrigin, messageProvider: "webchat" },
      false,
    ],
    ...[false, undefined].map((senderIsOwner): [string, ToolOverrides, boolean] => [
      `internal requester with current owner=${senderIsOwner}`,
      {
        requesterOrigin: { ...internalOrigin, operatorProfileId: "requester" },
        messageProvider: "webchat",
        senderIsOwner,
      },
      false,
    ]),
  ])("applies wildcard sender policy for %s", async (_name, params, available) => {
    const result = await resolveNodeExecTools({
      cfg: wildcardExecDeny,
      sessionKey: "agent:main:main",
      ...params,
    });

    expect(result.tools.some((tool) => tool.name === "exec")).toBe(available);
    if (available) {
      expect(readCreateToolsArgs().pluginToolDenylist).not.toContain("exec");
    } else {
      expect(readCreateToolsArgs().pluginToolDenylist).toContain("exec");
    }
  });

  it.each([
    { nodeExecAllowed: true, available: false },
    { nodeExecAllowed: undefined, available: true },
  ])(
    "applies wildcard sender policy to a senderless capped grant: nodeExecAllowed=$nodeExecAllowed",
    async ({ nodeExecAllowed, available }) => {
      const result = await resolveTools({
        cfg: { tools: { toolsBySender: { "*": { deny: ["sessions_spawn"] } } } },
        sessionKey: "agent:main:voice:15550001234",
        senderIsOwner: true,
        messageProvider: "voice",
        toolsAllow: ["read", "sessions_spawn"],
        nodeExecAllowed,
      });

      expect(toolNames(result).includes("sessions_spawn")).toBe(available);
      expect(toolNames(result)).toContain("read");
    },
  );

  it("does not inherit node-only exec as a generic child or cron capability", async () => {
    const result = await resolveNodeExecTools({
      cfg: { tools: { allow: ["exec", "sessions_spawn", "automations"] } },
    });

    expect(toolNames(result)).toContain("exec");
    expect(readCreateToolsArgs().inheritedToolAllowlist).not.toContain("exec");
    expect(readCreateToolsArgs().cronCreatorToolAllowlist).not.toContainEqual(
      expect.objectContaining({ name: "exec" }),
    );
  });

  it.each([
    ["allows", undefined, ["sessions_spawn", "read", "edit", "exec"]],
    ["denies", ["exec"], ["sessions_spawn", "read", "edit"]],
  ])(
    "lets children inherit native coding authority the parent policy %s",
    async (_label, deny, inherited) => {
      mockTools("sessions_spawn");
      await resolveTools({
        cfg: { tools: { allow: ["sessions_spawn", "read", "edit", "exec"], deny } },
        senderIsOwner: true,
        nativeCronCreatorToolAllowlist: ["read", "edit", "exec", "write"],
      });

      const args = readCreateToolsArgs();
      expect(args.inheritedToolAllowlist).toEqual(inherited);
      expect(args.inheritedToolDenylist).toEqual(deny ?? []);
    },
  );

  it.each([
    ["with", ["read", "exec"], ["sessions_spawn", "read", "exec"]],
    ["without", undefined, ["sessions_spawn"]],
  ])(
    "caps children to a finite grant %s native authority",
    async (_label, nativeCronCreatorToolAllowlist, inherited) => {
      mockTools("sessions_spawn", "automations");
      const result = await resolveTools({
        toolsAllow: ["sessions_spawn"],
        nativeCronCreatorToolAllowlist,
      });
      result.captureFinalToolAllowlists?.(new Set(["sessions_spawn"]));

      expect(readCreateToolsArgs().inheritedToolAllowlist).toEqual(inherited);
    },
  );

  it("does not turn an unrestricted CLI transport catalog into a child tool cap", async () => {
    const names = ["sessions_spawn", "read"];
    mockTools(...names);
    const { mcpGrant } = prepareCliMcpGrant(
      {
        sessionId: "cli-parent",
        sessionFile: "fixture.jsonl",
        workspaceDir: "/workspace",
        prompt: "delegate",
        provider: "claude-cli",
        model: "fixture",
        runId: "cli-parent-run",
        timeoutMs: 1000,
      },
      {
        context: { sessionKey: "agent:main:direct:test", senderIsOwner: true },
        tools: names.map(makeTool),
        hostOwnedTools: ["read"],
        runtimeToolsAllowPolicy: ["*"],
        promptBuildRestrictsTools: false,
        nativeAuthorityAllowed: false,
        projectNativeToolAuthority: undefined,
      },
    );
    expect(mcpGrant?.context.toolsAllow).toEqual(names);
    const result = await resolveTools({
      ...mcpGrant?.context,
      nativeCronCreatorToolAllowlist: mcpGrant?.context.nativeCronCreatorToolAllowlist ?? undefined,
    });
    result.captureFinalToolAllowlists?.(new Set(names));
    expect(readCreateToolsArgs().inheritedToolAllowlist).toEqual([]);
  });

  it("lets children, not cron jobs, inherit a harness parent's allowed native tools", async () => {
    mockTools("sessions_spawn", "automations");
    const result = await resolveTools({
      cfg: { tools: { deny: ["exec"] } },
      senderIsOwner: true,
      toolsAllow: ["sessions_spawn", "automations"],
      nativeSpawnToolAllowlist: ["ls", "read", "exec"],
    });
    result.captureFinalToolAllowlists?.(new Set(["sessions_spawn", "automations"]));

    const args = readCreateToolsArgs();
    expect(args.inheritedToolAllowlist).toEqual(["sessions_spawn", "automations", "ls", "read"]);
    expect(args.cronCreatorToolAllowlist).toEqual([
      { name: "sessions_spawn" },
      { name: "automations" },
    ]);
  });

  it("captures report-only authority after removing delegation launchers", async () => {
    const names = ["read", "sessions_spawn", "sessions_send", "cron", "gateway", "nodes"];
    createTools.mockReturnValueOnce(names.map(makeTool));
    const result = await resolveTools({
      cfg: { tools: { allow: names } },
      senderIsOwner: true,
      delegationCapability: "report_only",
    });
    expect(toolNames(result)).toEqual(["read", "cron", "gateway", "nodes"]);
    expect(readCreateToolsArgs().inheritedToolAllowlist).toEqual([
      "read",
      "automations",
      "gateway",
      "nodes",
    ]);
    expect(readCreateToolsArgs().cronCreatorToolAllowlist).toEqual([
      { name: "read" },
      { name: "automations" },
      { name: "gateway" },
      { name: "nodes" },
    ]);
  });

  it("narrows report-only loopback tools to their status actions", async () => {
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    createTools.mockReturnValueOnce([{ ...makeTool("cron"), execute }]);
    const cron = (
      await resolveTools({
        senderIsOwner: true,
        delegationCapability: "report_only",
      })
    ).tools.find((tool) => tool.name === "cron");
    await expect(cron?.execute("cron-status", { action: "status" })).resolves.toEqual({
      content: [],
      details: {},
    });
    await expect(cron?.execute("cron-add", { action: "add" })).rejects.toThrow(
      "New delegation is unavailable",
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
