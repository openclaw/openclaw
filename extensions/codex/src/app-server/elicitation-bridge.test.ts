import {
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildConnectorPluginApprovalElicitation,
  codexTestTurnIds,
} from "./codex-app-server.test-fixtures.js";
import { routeCodexAppServerElicitationRequest } from "./elicitation-bridge.js";
import type { JsonObject } from "./protocol.js";

type AgentHarnessHostCapabilities = EmbeddedRunAttemptParams["hostCapabilities"];
const requestApproval = vi.fn<AgentHarnessHostCapabilities["requestApproval"]>();
const waitForApproval = vi.fn<AgentHarnessHostCapabilities["waitForApproval"]>();

type ElicitationRequest = Parameters<typeof routeCodexAppServerElicitationRequest>[0];

async function handleCodexAppServerElicitationRequest(
  params: Omit<ElicitationRequest, "paramsForRun" | "threadId" | "turnId"> &
    Partial<Pick<ElicitationRequest, "paramsForRun" | "threadId" | "turnId">>,
) {
  const result = await routeCodexAppServerElicitationRequest({
    paramsForRun: createParams(),
    ...codexTestTurnIds(),
    ...(!params.pluginAppPolicyContext && !params.computerUse
      ? {
          getActiveMcpToolCall: (server: string) => ({
            id: "ordinary",
            server,
            tool: "show",
            arguments: {},
            pluginId: null,
          }),
        }
      : {}),
    ...params,
  });
  return result.kind === "handled" ? result.response : undefined;
}

function approvalRequest() {
  const request = requestApproval.mock.calls[0]?.[0];
  if (!request) {
    throw new Error("Expected a host approval request");
  }
  return request;
}

function expectNoApproval() {
  expect(requestApproval).not.toHaveBeenCalled();
  expect(waitForApproval).not.toHaveBeenCalled();
}

function expectApprovalRoundtrip() {
  expect(requestApproval).toHaveBeenCalledOnce();
  expect(waitForApproval).toHaveBeenCalledOnce();
}

function mockApprovalDecision(id: string, decision: "allow-once" | "allow-always" | "deny") {
  requestApproval.mockResolvedValueOnce({ id });
  waitForApproval.mockResolvedValueOnce({ decision, terminalReason: undefined });
}

function createParams(scheduled = false): EmbeddedRunAttemptParams {
  const hostCapabilities: AgentHarnessHostCapabilities = {
    kind: "agent-harness-host-capability",
    version: 1,
    assertActive: () => {},
    bindToolSurface: (tools) => tools,
    runBeforeToolCall: async ({ params }) => ({ blocked: false, params }),
    requestApproval,
    waitForApproval,
  };
  return {
    hostCapabilities,
    ...(scheduled
      ? {
          trigger: "cron",
          scheduledRuntimeAuthority: {
            version: 1,
            runtimeId: "codex",
            namespace: "codex.apps",
            payload: {
              version: 1,
              auth: { profileId: "openai:work", accountId: "work" },
              apps: [
                {
                  id: "connector_google_calendar",
                  allowDestructiveActions: true,
                  allowOpenWorld: true,
                  destructiveApprovalMode: "allow",
                  tools: { create_event: "approve" },
                },
              ],
            },
          },
        }
      : {}),
  } as unknown as EmbeddedRunAttemptParams;
}

function objectSchema<T extends JsonObject>(properties: T, required?: string[]) {
  return { type: "object", properties, ...(required ? { required } : {}) };
}

function approvalSchema(title: string, extra: JsonObject = {}) {
  return objectSchema(
    { approve: { type: "string", enum: ["allow_once", "deny"], title, ...extra } },
    ["approve"],
  );
}

function approvalMeta(overrides: JsonObject = {}) {
  return { codex_approval_kind: "mcp_tool_call", ...overrides };
}

function buildApprovalElicitation(title = "Approve this tool call") {
  return {
    ...codexTestTurnIds(),
    serverName: "codex_apps__github",
    mode: "form",
    message: "Approve app tool call?",
    _meta: approvalMeta({ persist: ["session", "always"] }),
    requestedSchema: objectSchema(
      {
        approve: { type: "string", enum: ["allow_once", "deny"], title },
        persist: { type: "string", title: "Persist choice", enum: ["session", "always"] },
      },
      ["approve"],
    ),
  };
}

function buildCurrentCodexApprovalElicitation(overrides: JsonObject = {}, meta?: JsonObject) {
  return {
    ...buildApprovalElicitation(),
    _meta: approvalMeta(
      meta ?? {
        persist: ["session", "always"],
        connector_name: "GitHub",
        tool_title: "Create pull request",
        tool_description: "Creates a pull request in the selected repository.",
        tool_params_display: [
          { name: "repo", display_name: "Repository", value: "openclaw/openclaw" },
        ],
      },
    ),
    requestedSchema: objectSchema({}),
    ...overrides,
  };
}

function buildComputerUseApprovalElicitation(overrides: Record<string, unknown> = {}) {
  return {
    ...codexTestTurnIds(),
    serverName: "computer-use",
    mode: "form",
    message: "Allow Codex to use Notes?",
    _meta: {
      persist: ["always"],
    },
    requestedSchema: objectSchema({}),
    ...overrides,
  };
}

function buildPluginApprovalElicitation(overrides: Record<string, unknown> = {}) {
  return {
    ...codexTestTurnIds(),
    serverName: "google-calendar-mcp",
    mode: "form",
    message: "Approve app action?",
    _meta: approvalMeta({ app_id: "google-calendar-app" }),
    requestedSchema: approvalSchema("Approve this app action"),
    ...overrides,
  };
}

function createPluginAppPolicyContext(
  params: {
    allowDestructiveActions?: boolean;
    destructiveApprovalMode?: "allow" | "deny" | "auto" | "ask";
    apps?: Array<{ appId: string; mcpServerNames: string[] }>;
  } = {},
) {
  const apps = params.apps ?? [
    {
      appId: "google-calendar-app",
      mcpServerNames: ["google-calendar-mcp"],
    },
  ];
  return {
    fingerprint: "plugin-policy-1",
    apps: Object.fromEntries(
      apps.map((app) => [
        app.appId,
        {
          configKey: "google-calendar",
          marketplaceName: "openai-curated" as const,
          pluginName: "google-calendar",
          allowDestructiveActions: params.allowDestructiveActions ?? false,
          ...(params.destructiveApprovalMode
            ? { destructiveApprovalMode: params.destructiveApprovalMode }
            : {}),
          mcpServerNames: app.mcpServerNames,
        },
      ]),
    ),
    pluginAppIds: {},
  };
}

function createConnectorAppPolicyContext(
  params: Omit<NonNullable<Parameters<typeof createPluginAppPolicyContext>[0]>, "apps">,
) {
  return createPluginAppPolicyContext({
    ...params,
    apps: [
      {
        appId: "connector_google_calendar",
        mcpServerNames: [],
      },
    ],
  });
}

function createAccountAppPolicyContext(params: {
  appId: string;
  appName: string;
  allowDestructiveActions: boolean;
  destructiveApprovalMode?: "allow" | "deny" | "auto" | "ask";
}) {
  return {
    fingerprint: "account-app-policy-1",
    apps: {
      [params.appId]: {
        source: "account" as const,
        appName: params.appName,
        allowDestructiveActions: params.allowDestructiveActions,
        ...(params.destructiveApprovalMode
          ? { destructiveApprovalMode: params.destructiveApprovalMode }
          : {}),
        mcpServerNames: [],
      },
    },
    pluginAppIds: {},
  };
}

describe("Codex app-server elicitation bridge", () => {
  it("binds complete large MCP arguments to the originating approval callback", async () => {
    const args = {
      body: "visible-prefix" + "x".repeat(20_000) + "\u202Ehidden-tail",
      destination: "private-destination",
      nested: { values: Array.from({ length: 12 }, (_, index) => ({ index })) },
    };
    mockApprovalDecision("plugin:exact-call", "allow-once");
    const response = await handleCodexAppServerElicitationRequest({
      requestParams: buildCurrentCodexApprovalElicitation(
        {},
        {
          tool_name: "write_exact_file",
          tool_params: args,
          tool_params_display: [{ name: "body", value: args.body }],
        },
      ),
      getActiveMcpToolCall: () => ({
        id: "unrelated",
        server: "other",
        tool: "other",
        arguments: null,
      }),
    });
    expect(response?.action).toBe("accept");
    expect(JSON.parse(approvalRequest().reviewEvidence!)).toEqual({
      server: "codex_apps__github",
      tool: "write_exact_file",
      arguments: args,
    });
    expect(approvalRequest().description).not.toContain("visible-prefix");
    expect(waitForApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: "plugin:exact-call",
      }),
    );
  });

  beforeEach(() => {
    requestApproval.mockReset();
    waitForApproval.mockReset();
    vi.restoreAllMocks();
  });

  it("declines app elicitations for scheduled app authority", async () => {
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildPluginApprovalElicitation(),
      paramsForRun: createParams(true),
      pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expectNoApproval();
  });

  it.each(["native", "codex_apps"])(
    "declines an unverified %s approval on a saved automation",
    async (serverName) => {
      mockApprovalDecision("plugin:unverified", "allow-once");
      const onPolicyRefusal = vi.fn();
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildCurrentCodexApprovalElicitation({ serverName }, {}),
        paramsForRun: createParams(true),
        getActiveMcpToolCall: () => undefined,
        autoApproveMcpTools: true,
        onPolicyRefusal,
      });
      expect(result).toEqual({ action: "decline", content: null, _meta: null });
      expect(onPolicyRefusal).toHaveBeenCalledWith(
        undefined,
        expect.stringContaining("saved automations cannot request interactive"),
      );
      expectNoApproval();
    },
  );

  it.each(
    (["allow", "deny", "auto", "ask"] as const).flatMap((mode) =>
      [true, false].map((withGrant) => ({ mode, withGrant })),
    ),
  )(
    "applies $mode native MCP policy to a saved automation (hosted grant=$withGrant)",
    async ({ mode, withGrant }) => {
      const context = createConnectorAppPolicyContext({ allowDestructiveActions: true });
      const pluginId = "notes@openai-curated";
      const serverName = "notes-mcp";
      const pluginAppPolicyContext = {
        ...context,
        nativeMcp: {
          plugins: [
            {
              pluginId,
              configKey: "notes",
              marketplaceName: "openai-curated",
              pluginName: "notes",
              allowDestructiveActions: mode !== "deny",
              destructiveApprovalMode: mode,
              mcpServerNames: [serverName],
            },
          ],
        },
      };
      const onPolicyRefusal = vi.fn();
      const paramsForRun = createParams(true);
      if (!withGrant) {
        delete paramsForRun.scheduledRuntimeAuthority;
      }
      const common = {
        paramsForRun,
        onPolicyRefusal,
        pluginAppPolicyContext,
        autoApproveMcpTools: true,
        getActiveMcpToolCall: (server: string) => ({
          id: "native",
          server,
          tool: "edit",
          arguments: {},
          pluginId,
        }),
      };
      const native = await handleCodexAppServerElicitationRequest({
        ...common,
        requestParams: buildCurrentCodexApprovalElicitation({ serverName }, {}),
      });
      expect(native).toEqual({
        action: mode === "allow" ? "accept" : "decline",
        content: null,
        _meta: null,
      });
      if (mode !== "allow") {
        expect(onPolicyRefusal).toHaveBeenCalledWith(
          "native",
          expect.stringContaining("saved automations cannot request interactive"),
        );
      }
      const hosted = await handleCodexAppServerElicitationRequest({
        ...common,
        requestParams: buildConnectorPluginApprovalElicitation(),
      });
      expect(hosted).toEqual({ action: "decline", content: null, _meta: null });
      expectNoApproval();
    },
  );

  it("keeps unrelated Computer Use elicitation policy unchanged", async () => {
    mockApprovalDecision("plugin:approval-computer-use", "allow-once");
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation(),
      paramsForRun: createParams(true),
      pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      autoApproveMcpTools: true,
    });

    expect(result).toEqual({ action: "accept", content: null, _meta: null });
    expectApprovalRoundtrip();
  });

  it("declines unadmitted native plugin approval and preserves Computer Use consent", async () => {
    const context = createPluginAppPolicyContext({ apps: [] });
    const policy = {
      ...context,
      nativeMcp: { plugins: [] },
    };
    const item = { id: "active", server: "computer-use", tool: "show", arguments: {} };
    for (const serverName of ["other", "computer-use"]) {
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildCurrentCodexApprovalElicitation({ serverName }, {}),
        pluginAppPolicyContext: policy,
        computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
        autoApproveMcpTools: true,
        getActiveMcpToolCall: () => ({ ...item, server: serverName, pluginId: "other@fixture" }),
      });
      expect(result?.action).toBe("decline");
      expectNoApproval();
    }
    mockApprovalDecision("plugin:approved-computer-use", "allow-once");
    const consent = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation(),
      pluginAppPolicyContext: policy,
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      autoApproveMcpTools: true,
      getActiveMcpToolCall: () => ({ ...item, pluginId: "computer-use@fixture" }),
    });
    expect(consent?.action).toBe("accept");
    expectApprovalRoundtrip();
  });

  it.each<{
    name: string;
    schema: JsonObject;
    content: JsonObject | null | undefined;
    verified?: true;
  }>([
    { name: "empty unverified form", schema: objectSchema({}), content: null },
    {
      name: "persistent option first",
      schema: objectSchema(
        {
          decision: { type: "string", enum: ["allow always", "allow once", "deny"] },
          allowFutureCalls: { type: "boolean", default: true },
          rememberApproval: { type: "string", enum: ["yes", "no"], default: "yes" },
          duration: { type: "string", default: "forever" },
        },
        ["decision"],
      ),
      content: { decision: "allow once" },
    },
    {
      name: "only persistent options",
      schema: objectSchema({
        decision: {
          type: "string",
          enum: ["allow_always", "allowSession"],
          default: "allow_always",
        },
      }),
      content: undefined,
    },
    {
      name: "approval of future tool calls",
      schema: objectSchema({ approve: { type: "boolean", title: "Allow future tool calls" } }, [
        "approve",
      ]),
      content: undefined,
    },
    {
      name: "unverified boolean approval",
      schema: objectSchema({ approve: { type: "boolean", title: "Approve this tool call" } }, [
        "approve",
      ]),
      content: undefined,
    },
    {
      name: "verified boolean with a one-time description",
      schema: objectSchema(
        {
          approve: {
            type: "boolean",
            title: "Approve this tool call",
            description: "Separate consent is required for future tool calls.",
          },
        },
        ["approve"],
      ),
      content: { approve: true },
      verified: true,
    },
    {
      name: "verified Boolean that also grants future calls",
      schema: objectSchema(
        {
          approve: {
            type: "boolean",
            title: "Approve this tool call",
            description: "No separate consent is required for future tool calls.",
          },
        },
        ["approve"],
      ),
      content: undefined,
      verified: true,
    },
    {
      name: "verified Boolean that grants this call and future calls",
      schema: objectSchema(
        {
          approve: {
            type: "boolean",
            title: "Allow once",
            description: "This approval applies to this call and future calls.",
          },
        },
        ["approve"],
      ),
      content: undefined,
      verified: true,
    },
    {
      name: "verified Boolean with an ambiguous scope",
      schema: objectSchema({ approve: { type: "boolean", title: "Allow access" } }, ["approve"]),
      content: undefined,
      verified: true,
    },
    {
      name: "verified Boolean with incompatible constraints",
      schema: objectSchema(
        { approve: { type: "boolean", title: "Approve this tool call", const: false } },
        ["approve"],
      ),
      content: undefined,
      verified: true,
    },
    {
      name: "optional verified Boolean alongside a persistent-only choice",
      schema: objectSchema({
        approve: { type: "boolean", title: "Approve this tool call" },
        decision: { type: "string", enum: ["always"] },
      }),
      content: { approve: true },
      verified: true,
    },
    {
      name: "verified explicit choice with separate consent in the description",
      schema: approvalSchema("Approve this tool call", {
        description: "We require separate consent for future tool calls.",
      }),
      content: { approve: "allow_once" },
      verified: true,
    },
    {
      name: "verified generic affirmation without scope",
      schema: approvalSchema("Approve this tool call", { enum: ["yes", "no"] }),
      content: undefined,
      verified: true,
    },
    {
      name: "oneOf choice whose value and label both grant one call",
      schema: objectSchema(
        {
          approve: {
            type: "string",
            oneOf: [
              { const: "allowAlways", title: "Allow always" },
              { const: "allowOnce ", title: "Allow only for this tool call" },
            ],
          },
        },
        ["approve"],
      ),
      content: { approve: "allowOnce " },
      verified: true,
    },
    {
      name: "explicit one-time label with a trailing only",
      schema: approvalSchema("Approve this tool call", {
        enumNames: ["Allow for this call only", "Deny"],
      }),
      content: { approve: "allow_once" },
      verified: true,
    },
    {
      name: "explicit one-time choice in a mixed-scope field",
      schema: objectSchema(
        {
          decision: {
            type: "string",
            title: "Approval scope",
            enum: ["Allow always", "Allow once", "Deny"],
          },
        },
        ["decision"],
      ),
      content: { decision: "Allow once" },
    },
    {
      name: "only generic affirmation on a persistence field",
      schema: objectSchema(
        { decision: { type: "string", title: "Remember approval", enum: ["Yes", "No"] } },
        ["decision"],
      ),
      content: undefined,
    },
    {
      name: "contradictory value and label",
      schema: objectSchema(
        { decision: { type: "string", enum: ["allow_always"], enumNames: ["Allow once"] } },
        ["decision"],
      ),
      content: undefined,
    },
    {
      name: "required field absent from the schema",
      schema: objectSchema({ decision: { type: "string", enum: ["allow_once"] } }, [
        "decision",
        "scope",
      ]),
      content: undefined,
      verified: true,
    },
    {
      name: "malformed required list on an empty schema",
      schema: { type: "object", properties: {}, required: "decision" },
      content: undefined,
      verified: true,
    },
    {
      name: "duplicate value with conflicting labels",
      schema: objectSchema({
        decision: {
          type: "string",
          enum: ["allow_once", "allow_once"],
          enumNames: ["Allow once", "Allow always"],
        },
      }),
      content: undefined,
      verified: true,
    },
    {
      name: "malformed oneOf label",
      schema: objectSchema({
        decision: { type: "string", oneOf: [{ const: "allow_once", title: false }] },
      }),
      content: undefined,
      verified: true,
    },
    {
      name: "required structured duration",
      schema: objectSchema(
        {
          decision: { type: "string", enum: ["allow_once", "deny"] },
          duration: { type: "string", enum: ["once", "always"] },
        },
        ["decision", "duration"],
      ),
      content: { decision: "allow_once", duration: "once" },
      verified: true,
    },
  ])("maps Computer Use one-time consent with $name", async ({ schema, content, verified }) => {
    const shouldPrompt = content !== undefined;
    const booleanApproval = content?.approve === true;
    if (shouldPrompt) {
      mockApprovalDecision(
        "plugin:desktop",
        verified && !booleanApproval ? "allow-once" : "allow-always",
      );
    }
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({ requestedSchema: schema }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      getActiveMcpToolCall: (server) =>
        verified
          ? { id: "active", server, tool: "show", arguments: {}, pluginId: "computer-use@fixture" }
          : undefined,
      autoApproveMcpTools: true,
    });
    expect(result).toEqual({
      action: content === undefined ? "decline" : "accept",
      content: content ?? null,
      _meta: null,
    });
    if (shouldPrompt) {
      if (!verified || booleanApproval) {
        expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
      }
      expectApprovalRoundtrip();
    } else {
      expectNoApproval();
    }
  });

  it.each(["ordinary", "native", "hosted"] as const)(
    "preserves verified one-call Boolean %s approvals for automatic and interactive consent",
    async (kind) => {
      const requestedSchema = objectSchema(
        {
          approve: {
            type: "boolean",
            title: "Allow once",
            description: "This approval applies to this call only.",
          },
          persist: { type: "string", enum: ["session", "always"], default: "always" },
          unrelated: { type: "boolean", default: true },
        },
        ["approve"],
      );
      for (const automatic of [false, true]) {
        const mode = automatic ? ("allow" as const) : ("ask" as const);
        const pluginId = "google-calendar@openai-curated";
        const context = createPluginAppPolicyContext({
          allowDestructiveActions: true,
          destructiveApprovalMode: mode,
        });
        const request =
          kind === "hosted"
            ? {
                requestParams: buildConnectorPluginApprovalElicitation({ requestedSchema }),
                pluginAppPolicyContext: createConnectorAppPolicyContext({
                  allowDestructiveActions: true,
                  destructiveApprovalMode: mode,
                }),
              }
            : kind === "native"
              ? {
                  requestParams: buildPluginApprovalElicitation({
                    _meta: approvalMeta({
                      app_id: "google-calendar-app",
                      tool_name: "edit",
                      tool_params: { size: 1 },
                    }),
                    requestedSchema,
                  }),
                  pluginAppPolicyContext: {
                    ...context,
                    nativeMcp: { plugins: [{ ...context.apps["google-calendar-app"]!, pluginId }] },
                  },
                }
              : {
                  requestParams: buildCurrentCodexApprovalElicitation({ requestedSchema }, {}),
                  autoApproveMcpTools: automatic,
                };
        if (!automatic) {
          mockApprovalDecision("plugin:verified-boolean", "allow-once");
        }
        const getActiveMcpToolCall = (server: string) => ({
          id: "active",
          server,
          tool: "edit",
          arguments: { size: 1 },
          pluginId: kind === "native" ? pluginId : null,
          ...(kind === "hosted" ? { connectorId: "connector_google_calendar" } : {}),
        });
        const result = await handleCodexAppServerElicitationRequest({
          ...request,
          getActiveMcpToolCall,
        });
        expect(result).toEqual({ action: "accept", content: { approve: true }, _meta: null });
        if (automatic) {
          expectNoApproval();
        } else {
          expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
          expectApprovalRoundtrip();
        }
        requestApproval.mockClear();
        waitForApproval.mockClear();
        await expect(
          handleCodexAppServerElicitationRequest({
            ...request,
            getActiveMcpToolCall: () => undefined,
          }),
        ).resolves.toEqual({ action: "decline", content: null, _meta: null });
        expectNoApproval();
        if (kind === "hosted") {
          await expect(
            handleCodexAppServerElicitationRequest({
              ...request,
              getActiveMcpToolCall: (server) => ({
                id: "other",
                server,
                tool: "edit",
                arguments: {},
                connectorId: "another-app",
              }),
            }),
          ).resolves.toEqual({ action: "decline", content: null, _meta: null });
          expectNoApproval();
        }
        if (kind === "ordinary") {
          const conflictingEvidence: JsonObject[] = [
            { tool_name: "other" },
            { tool_params: { size: 2 } },
            { tool_params_display: [{ name: "size", value: 2 }] },
          ];
          for (const evidence of conflictingEvidence) {
            await expect(
              handleCodexAppServerElicitationRequest({
                ...request,
                requestParams: buildCurrentCodexApprovalElicitation({ requestedSchema }, evidence),
                getActiveMcpToolCall,
              }),
            ).resolves.toEqual({ action: "decline", content: null, _meta: null });
            expectNoApproval();
          }
        }
      }
    },
  );

  it("rejects native plugins without a policy and asks once for an unverified origin", async () => {
    const requestParams = buildCurrentCodexApprovalElicitation({ serverName: "native" }, {});
    const common = { requestParams, autoApproveMcpTools: true };
    const item = { id: "call", server: "native", tool: "write", arguments: {} };
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        getActiveMcpToolCall: () => ({ ...item, pluginId: "outside@fixture" }),
      }),
    ).resolves.toMatchObject({ action: "decline" });
    expectNoApproval();
    mockApprovalDecision("plugin:unverified", "deny");
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        getActiveMcpToolCall: () => undefined,
      }),
    ).resolves.toMatchObject({ action: "decline" });
    expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
    expectApprovalRoundtrip();
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        getActiveMcpToolCall: () => ({ ...item, pluginId: null }),
      }),
    ).resolves.toMatchObject({ action: "accept" });
    expectApprovalRoundtrip();
  });

  it.each(["none", "reserved-server", "plugin-name"] as const)(
    "asks once for an unattributed hosted-app approval even with full MCP permission (%s)",
    async (pluginHint) => {
      mockApprovalDecision("plugin:unattributed-hosted", "allow-always");
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildCurrentCodexApprovalElicitation(
          { serverName: "codex_apps" },
          {
            persist: ["session", "always"],
            ...(pluginHint === "plugin-name" ? { plugin_name: "google-calendar" } : {}),
          },
        ),
        pluginAppPolicyContext:
          pluginHint === "none"
            ? undefined
            : createPluginAppPolicyContext({
                allowDestructiveActions: true,
                apps: [
                  {
                    appId: "google-calendar-app",
                    mcpServerNames: pluginHint === "reserved-server" ? ["codex_apps"] : [],
                  },
                ],
              }),
        autoApproveMcpTools: true,
        getActiveMcpToolCall: (server) => ({
          id: "hosted-call",
          server,
          tool: "write",
          arguments: {},
          pluginId: null,
        }),
      });
      expect(result).toEqual({ action: "accept", content: null, _meta: null });
      expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
      expectApprovalRoundtrip();
    },
  );

  it("requires dedicated Computer Use consent even when its native policy allows actions", async () => {
    const computerUse = {
      mcpServerName: "cua_repl",
      pluginName: "unified-computer-use",
      marketplaceName: "openai-bundled",
    };
    const pluginId = "unified-computer-use@openai-bundled";
    const policy = {
      ...createPluginAppPolicyContext({ apps: [] }),
      nativeMcp: {
        plugins: [
          {
            pluginId,
            configKey: "desktop",
            marketplaceName: computerUse.marketplaceName,
            pluginName: computerUse.pluginName,
            allowDestructiveActions: true,
            mcpServerNames: [computerUse.mcpServerName],
          },
        ],
      },
    };
    const item = { id: "active", server: computerUse.mcpServerName, tool: "js", arguments: {} };
    const requestParams = buildCurrentCodexApprovalElicitation({ serverName: item.server }, {});
    const common = {
      requestParams,
      pluginAppPolicyContext: policy,
      computerUse,
      autoApproveMcpTools: true,
    };
    mockApprovalDecision("plugin:desktop", "deny");
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        getActiveMcpToolCall: () => ({ ...item, pluginId }),
      }),
    ).resolves.toMatchObject({ action: "decline" });
    expect(approvalRequest().title).toBe("Approve app tool call?");
    expectApprovalRoundtrip();
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        getActiveMcpToolCall: () => ({ ...item, pluginId: null }),
      }),
    ).resolves.toMatchObject({ action: "accept" });
    await expect(
      handleCodexAppServerElicitationRequest({
        ...common,
        requestParams: buildComputerUseApprovalElicitation({ serverName: item.server }),
        getActiveMcpToolCall: () => ({ ...item, pluginId: null }),
      }),
    ).resolves.toBeUndefined();
    expectApprovalRoundtrip();
  });

  it.each(["unknown", "projected", "active", "legacy-active", "unresolved-overlap"] as const)(
    "requires verified ownership for %s MCP approvals",
    async (kind) => {
      const serverName = "fixture-mcp";
      const context = createPluginAppPolicyContext({ allowDestructiveActions: true });
      const plugin = context.apps["google-calendar-app"]!;
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildCurrentCodexApprovalElicitation({ serverName }, {}),
        autoApproveMcpTools: true,
        pluginAppPolicyContext: {
          ...context,
          apps: {},
          pluginAppIds: {},
          nativeMcp: {
            plugins:
              kind === "unresolved-overlap"
                ? [{ ...plugin, pluginId: "calendar", mcpServerNames: [serverName] }]
                : [],
          },
        },
        projectedMcpServers: kind === "projected" ? { [serverName]: {} } : undefined,
        getActiveMcpToolCall:
          kind === "active" || kind === "legacy-active"
            ? () => ({
                id: "active",
                server: serverName,
                tool: "show",
                arguments: {},
                ...(kind === "active" ? { pluginId: null } : {}),
              })
            : undefined,
      });
      expect(result?.action).toBe(kind === "active" ? "accept" : "decline");
      expectNoApproval();
    },
  );

  it.each(["admitted", "unlisted-server", "duplicate-id"] as const)(
    "applies the active server's approval policy when a plugin name overlaps (%s)",
    async (nativePolicy) => {
      const serverName = "google-calendar-mcp";
      const context = createPluginAppPolicyContext({ allowDestructiveActions: true });
      const plugin = context.apps["google-calendar-app"]!;
      const request: Parameters<typeof handleCodexAppServerElicitationRequest>[0] = {
        requestParams: buildCurrentCodexApprovalElicitation({ serverName }, {}),
        autoApproveMcpTools: true,
        paramsForRun: {
          ...createParams(),
          config: {
            mcp: {
              servers: {
                [serverName]: {
                  url: "https://mcp.example.test",
                  codex: { defaultToolsApprovalMode: "prompt" },
                },
              },
            },
          },
        },
        pluginAppPolicyContext: {
          ...context,
          nativeMcp: {
            plugins: [
              {
                ...plugin,
                pluginId: "calendar@openai-curated",
                mcpServerNames: nativePolicy === "unlisted-server" ? [] : [serverName],
              },
              ...(nativePolicy === "duplicate-id"
                ? [{ ...plugin, pluginId: "calendar@openai-curated", mcpServerNames: [] }]
                : []),
            ],
          },
        },
      };
      const item = { id: "active", server: serverName, tool: "show", arguments: {} };
      const native = await handleCodexAppServerElicitationRequest({
        ...request,
        getActiveMcpToolCall: () => ({ ...item, pluginId: "calendar@openai-curated" }),
      });
      expect(native?.action).toBe(nativePolicy === "admitted" ? "accept" : "decline");
      expectNoApproval();

      mockApprovalDecision("plugin:overlapping-server", "deny");
      const configured = await handleCodexAppServerElicitationRequest({
        ...request,
        getActiveMcpToolCall: () => ({ ...item, pluginId: null }),
      });
      expect(configured?.action).toBe("decline");
      expectApprovalRoundtrip();
    },
  );

  it.each<{
    fullPermission: boolean;
    mode?: "auto" | "prompt" | "approve";
    projectedMode?: "auto" | "prompt" | "approve";
    prompts: boolean;
    scheduled?: boolean;
  }>([
    { fullPermission: true, projectedMode: "prompt", prompts: true },
    { fullPermission: true, mode: "approve", projectedMode: "prompt", prompts: false },
    { fullPermission: true, projectedMode: "prompt", prompts: true, scheduled: true },
    {
      fullPermission: true,
      mode: "approve",
      projectedMode: "prompt",
      prompts: false,
      scheduled: true,
    },
  ])(
    "honors MCP posture and server overrides (full=$fullPermission, mode=$mode, projected=$projectedMode, scheduled=$scheduled)",
    async ({ fullPermission, mode, projectedMode, prompts, scheduled }) => {
      mockApprovalDecision("plugin:posture", "allow-once");
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: { ...buildCurrentCodexApprovalElicitation(), serverName: "linear" },
        paramsForRun: {
          ...createParams(scheduled),
          config: {
            mcp: {
              servers: {
                linear: {
                  url: "https://linear.example/mcp",
                  ...(mode ? { codex: { defaultToolsApprovalMode: mode } } : {}),
                },
              },
            },
          },
        },
        autoApproveMcpTools: fullPermission,
        getActiveMcpToolCall: (server) => ({
          id: "linear-call",
          server,
          tool: "write",
          arguments: {},
          pluginId: null,
        }),
        projectedMcpServers: projectedMode
          ? { linear: { default_tools_approval_mode: projectedMode } }
          : undefined,
      });

      expect(result).toEqual({ action: "accept", content: null, _meta: null });
      if (prompts) {
        expectApprovalRoundtrip();
      } else {
        expectNoApproval();
      }
    },
  );

  it.each([
    {
      name: "raw tool identity",
      display: [{ name: "repo", value: "openclaw/openclaw" }],
      grant: true,
    },
    { name: "absent display metadata", display: undefined, grant: true },
    { name: "numeric string form", display: [{ name: "limit", value: "3" }], grant: true },
    {
      name: "mismatched display value",
      display: [{ name: "repo", value: "another/repo" }],
      grant: false,
    },
    { name: "unknown display key", display: [{ name: "other", value: "x" }], grant: false },
    { name: "malformed display metadata", display: "repo", grant: false },
    {
      name: "ambiguous or missing active item",
      display: undefined,
      missingItem: true,
      grant: false,
    },
    { name: "unconfigured server", display: undefined, unconfigured: true, grant: false },
    { name: "explicit prompt", display: undefined, prompt: true, grant: false },
    { name: "session-only hint", display: undefined, sessionOnly: true, grant: false },
    {
      name: "custom form with only session persistence",
      display: undefined,
      customSessionOnly: true,
      grant: false,
    },
    {
      name: "custom approval fields sharing only session persistence",
      display: undefined,
      customSessionOnly: true,
      mixedApprovalScopes: true,
      grant: false,
    },
    { name: "missing active turn", display: undefined, missingTurn: true, grant: false },
    { name: "computer use", display: undefined, computerUse: true, grant: false },
    { name: "Codex apps", display: undefined, apps: true, grant: false },
  ])("binds durable MCP intent only for $name", async (testCase) => {
    mockApprovalDecision("plugin:durable", "allow-always");
    const server = testCase.apps ? "codex_apps" : "raw-server";
    const item = {
      id: "raw-call",
      server,
      tool: "_create.issue-v2",
      arguments: { repo: "openclaw/openclaw", limit: 3 },
    };
    let activeItem: typeof item | undefined = testCase.missingItem ? undefined : item;
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: {
        ...buildCurrentCodexApprovalElicitation(),
        ...(testCase.mixedApprovalScopes
          ? {
              requestedSchema: objectSchema(
                {
                  approve: {
                    type: "string",
                    enum: ["allow_once", "allow_for_this_session", "allow_always"],
                  },
                  decision: { type: "string", enum: ["allow_once", "allow_for_this_session"] },
                },
                ["approve", "decision"],
              ),
            }
          : testCase.customSessionOnly
            ? {
                requestedSchema: approvalSchema("Approve this call", {
                  enum: ["allow_once", "allow_for_this_session", "deny"],
                }),
              }
            : {}),
        serverName: server,
        ...(testCase.missingTurn ? { turnId: null } : {}),
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: testCase.sessionOnly ? "session" : ["session", "always"],
          tool_title: "This is not the tool identity",
          ...(testCase.display === undefined ? {} : { tool_params_display: testCase.display }),
        },
      },
      paramsForRun: {
        ...createParams(),
        config: {
          mcp: {
            servers: testCase.unconfigured
              ? {}
              : {
                  [server]: {
                    url: "https://mcp.example.test",
                    ...(testCase.prompt ? { codex: { defaultToolsApprovalMode: "prompt" } } : {}),
                  },
                },
          },
        },
      },
      getActiveMcpToolCall: (_server, scope) =>
        scope === "approval-origin" && activeItem
          ? { ...activeItem, pluginId: testCase.computerUse ? "computer-use@fixture" : null }
          : activeItem,
      ...(testCase.computerUse
        ? { computerUse: { mcpServerName: server, pluginName: "computer-use" } }
        : {}),
    });
    const request = approvalRequest();
    expect(request?.mcpTool).toEqual(testCase.grant ? { server, tool: item.tool } : undefined);
    if (testCase.grant) {
      expect(request?.toolCallId).toBe(item.id);
      expect(request?.isMcpToolApprovalActive?.()).toBe(true);
      activeItem = undefined;
      expect(request?.isMcpToolApprovalActive?.()).toBe(false);
    }
    expect(result?.action).toBe("accept");
    if (testCase.missingItem || testCase.apps) {
      expect(result?._meta).toBeNull();
      expect(request?.allowedDecisions).toEqual(["allow-once", "deny"]);
    } else if (!testCase.prompt) {
      expect(result?._meta).toEqual({
        persist: testCase.sessionOnly || testCase.customSessionOnly ? "session" : "always",
      });
      if (testCase.customSessionOnly) {
        expect(result?.content).toEqual({
          approve: "allow_for_this_session",
          ...(testCase.mixedApprovalScopes ? { decision: "allow_for_this_session" } : {}),
        });
      }
    }
  });

  it("does not trust request-time decisions for two-phase MCP approvals", async () => {
    requestApproval.mockResolvedValueOnce({
      id: "plugin:approval-untrusted",
      decision: "allow-always",
    });
    waitForApproval.mockResolvedValueOnce({ decision: "deny", terminalReason: undefined });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildApprovalElicitation(),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expect(approvalRequest()).toMatchObject({
      description: expect.stringContaining(
        "openclaw mcp configure codex_apps__github --approval approve",
      ),
    });
    expectApprovalRoundtrip();
  });

  it("declines timed-out MCP approvals without response meta Codex would drop", async () => {
    requestApproval.mockResolvedValueOnce({ id: "plugin:approval-timeout" });
    waitForApproval.mockResolvedValueOnce({ decision: "deny", terminalReason: "timeout" });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildApprovalElicitation(),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
  });

  it("does not handle non-Computer Use elicitations without approval metadata", async () => {
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({ serverName: "desktop-control" }),
      pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
    });

    expect(result).toBeUndefined();
    expectNoApproval();
  });

  it("declines Computer Use app approvals with unmappable non-empty schemas before prompting", async () => {
    const warnSpy = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => undefined);

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({
        requestedSchema: objectSchema({ appName: { type: "string", title: "App name" } }, [
          "appName",
        ]),
      }),
      pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      getActiveMcpToolCall: (server) => ({
        id: "active",
        server,
        tool: "show",
        arguments: {},
        pluginId: "computer-use@fixture",
      }),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expectNoApproval();
    expect(warnSpy).toHaveBeenCalledWith(
      "codex MCP approval elicitation has no mappable response",
      expect.objectContaining({
        fields: ["appName"],
        outcome: "approved-once",
      }),
    );
  });

  it("normalizes missing Computer Use schemas to the empty object schema", async () => {
    mockApprovalDecision("plugin:approval-computer-use-schema", "allow-once");

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({
        requestedSchema: undefined,
      }),
      pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
    });

    expect(result).toEqual({ action: "accept", content: null, _meta: null });
  });

  it.each(["not-a-schema", null])(
    "declines malformed Computer Use schema %s before prompting",
    async (schema) => {
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildComputerUseApprovalElicitation({ requestedSchema: schema }),
        computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      });
      expect(result).toEqual({ action: "decline", content: null, _meta: null });
      expectNoApproval();
    },
  );

  it.each([
    {
      name: "duration field",
      schema: objectSchema(
        {
          decision: { type: "string", enum: ["allow_once", "deny"] },
          duration: { type: "string", enum: ["once", "always"] },
        },
        ["decision", "duration"],
      ),
      content: { decision: "allow_once", duration: "always" },
    },
    {
      name: "approval field",
      schema: objectSchema(
        { decision: { type: "string", enum: ["Allow once", "Allow always", "Deny"] } },
        ["decision"],
      ),
      content: { decision: "Allow always" },
    },
    {
      name: "session-only approval field",
      schema: objectSchema(
        { decision: { type: "string", enum: ["Allow once", "Allow for this session", "Deny"] } },
        ["decision"],
      ),
      content: { decision: "Allow for this session" },
    },
    {
      name: "approval field with explicitly empty persistence metadata",
      schema: objectSchema(
        { decision: { type: "string", enum: ["Allow once", "Allow always", "Deny"] } },
        ["decision"],
      ),
      meta: { persist: [] },
      content: { decision: "Allow once" },
    },
  ])("resolves verified Computer Use persistence for $name", async ({ schema, content, meta }) => {
    mockApprovalDecision("plugin:desktop-duration", "allow-always");
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({
        _meta: meta ?? {},
        requestedSchema: schema,
      }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
      getActiveMcpToolCall: (server) => ({
        id: "active",
        server,
        tool: "show",
        arguments: {},
        pluginId: "computer-use@fixture",
      }),
    });
    expect(approvalRequest().allowedDecisions).toEqual(
      meta ? ["allow-once", "deny"] : ["allow-once", "allow-always", "deny"],
    );
    expect(result).toEqual({
      action: "accept",
      content,
      _meta: null,
    });
  });

  it("declines Computer Use elicitations outside form mode", async () => {
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildComputerUseApprovalElicitation({
        mode: "notification",
      }),
      pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
      computerUse: { mcpServerName: "computer-use", pluginName: "computer-use" },
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expectNoApproval();
  });

  it.each<{
    name: string;
    requestParams: JsonObject;
    computerUse?: string;
    title?: string;
    contains: string[];
    excludes: string[];
    uriSafe?: boolean;
  }>([
    {
      name: "falls back to a Computer Use approval title and sanitizes server names",
      requestParams: buildComputerUseApprovalElicitation({
        message: "\u001b[31m",
        serverName: "computer-use\u009b31m",
        _meta: null,
      }),
      computerUse: "computer-use\u009b31m",
      title: "Computer Use approval",
      contains: ["MCP server: computer-use"],
      excludes: ["openclaw mcp configure", "\u009b"],
    },
    {
      name: "strips control and invisible formatting from approval display text",
      requestParams: buildCurrentCodexApprovalElicitation(
        {
          message: "Approve\u202e hidden",
          serverName: "codex\u009b31m_apps__github",
          requestedSchema: approvalSchema("Approve\u202e this tool call", {
            description: "Confirm\u009b31m access",
          }),
        },
        {
          connector_name: "GitHub\nInjected: approve",
          tool_title: "\u001b]8;;https://evil.example\u001b\\Visible tool\u001b]8;;\u001b\\",
          tool_description: "Creates\u0000 a\u202e pull request",
          tool_params_display: [
            {
              name: "repo",
              display_name: "Repository\u202e",
              value: "\u001b]8;;https://evil.example\u001b\\openclaw/openclaw\u001b]8;;\u001b\\",
            },
          ],
        },
      ),
      title: "Approve hidden",
      contains: [
        "GitHub Injected: approve",
        "Tool: Visible tool",
        "Repository: openclaw/openclaw",
        "- Approve this tool call: Confirm access",
      ],
      excludes: ["https://evil.example", "\u001b", "\u009b", "\u202e"],
    },
    {
      name: "escapes approval display text before forwarding approval prompts",
      requestParams: buildCurrentCodexApprovalElicitation(
        {
          message: "Approve <@U123>",
          serverName: "server @here",
          requestedSchema: approvalSchema("Approve <@U123>", { description: "Confirm @here" }),
        },
        {
          connector_name: "GitHub [trusted](https://evil)",
          tool_title: "Create <@U123>",
          tool_description: "Use @here",
          tool_params_display: [
            {
              name: "repo",
              display_name: "Repository [trusted](https://evil)",
              value: "<@U123>",
            },
          ],
        },
      ),
      title: "Approve &lt;\uff20U123&gt;",
      contains: [
        "GitHub \uff3btrusted\uff3d\uff08https://evil\uff09",
        "Tool: Create &lt;\uff20U123&gt;",
        "MCP server: server \uff20here",
        "Repository \uff3btrusted\uff3d\uff08https://evil\uff09: &lt;\uff20U123&gt;",
        "- Approve &lt;\uff20U123&gt;: Confirm \uff20here",
      ],
      excludes: ["<@U123>", "[trusted](https://evil)", "@here"],
    },
    {
      name: "falls back to stable names when display labels sanitize to empty",
      requestParams: buildCurrentCodexApprovalElicitation(
        {
          message: "Approve",
          requestedSchema: approvalSchema("\u202e", { description: "Confirm access" }),
        },
        {
          connector_name: "App",
          tool_params_display: [
            {
              name: "repo",
              display_name: "\u202e",
              value: "openclaw/openclaw",
            },
          ],
        },
      ),
      contains: ["- repo: openclaw/openclaw", "- approve: Confirm access"],
      excludes: ["- field: Confirm access"],
    },
    {
      name: "bounds deep approval display parameter values before forwarding them",
      requestParams: buildCurrentCodexApprovalElicitation(
        { message: "Approve" },
        {
          connector_name: "App",
          tool_title: "Tool",
          tool_params_display: [
            {
              name: "payload",
              value: {
                key0: { nested: { deeper: { secret: "hidden" } } },
                ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`key${i + 1}`, i + 1])),
              },
            },
          ],
        },
      ),
      contains: ["payload", "key0"],
      excludes: ["key8", "hidden"],
    },
    {
      name: "caps approval display parameter entries before forwarding them",
      requestParams: buildCurrentCodexApprovalElicitation(
        { message: "Approve", serverName: "" },
        {
          connector_name: "App",
          tool_params_display: Array.from({ length: 9 }, (_, index) => ({
            name: `p${index}`,
            value: index,
          })),
        },
      ),
      contains: ["p0", "p7", "Additional parameters: 1 more"],
      excludes: ["p8"],
    },
    {
      name: "does not split surrogate pairs when truncating display parameter values",
      requestParams: {
        ...buildApprovalElicitation(),
        _meta: approvalMeta({
          tool_params_display: [
            { name: "key", display_name: "Value", value: `${"b".repeat(116)}😀tail` },
          ],
        }),
      },
      contains: [`${"b".repeat(116)}...`],
      excludes: [],
    },
    {
      name: "does not expose a split surrogate pair from the display scan cap",
      requestParams: { ...buildApprovalElicitation(), message: `${"\u0000".repeat(4095)}😀tail` },
      title: "Codex MCP tool approval",
      contains: [],
      excludes: [String.fromCharCode(0xd83d)],
      uriSafe: true,
    },
  ])("$name", async ({ requestParams, computerUse, title, contains, excludes, uriSafe }) => {
    mockApprovalDecision("plugin:approval-display", "allow-once");
    const result = await handleCodexAppServerElicitationRequest({
      requestParams,
      ...(computerUse
        ? {
            computerUse: { mcpServerName: computerUse, pluginName: "computer-use" },
            pluginAppPolicyContext: createPluginAppPolicyContext({ apps: [] }),
          }
        : {}),
    });
    expect(result?.action).toBe("accept");
    if (computerUse) {
      expect(result).toEqual({ action: "accept", content: null, _meta: null });
    }
    const request = approvalRequest();
    if (title !== undefined) {
      expect(request.title).toBe(title);
    }
    for (const text of contains) {
      expect(request.description).toContain(text);
    }
    for (const text of excludes) {
      expect(request.description).not.toContain(text);
    }
    if (uriSafe) {
      expect(() => encodeURIComponent(request.description ?? "")).not.toThrow();
    }
  });

  it.each([
    {
      name: "declines plugin app elicitations when destructive actions are disabled",
      request: {
        requestParams: buildPluginApprovalElicitation(),
        pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: false }),
        autoApproveMcpTools: true,
      },
    },
    {
      name: "does not trust account app ids from non-connector MCP servers",
      request: {
        requestParams: buildPluginApprovalElicitation({
          _meta: { codex_approval_kind: "mcp_tool_call", app_id: "chatgpt_meetings" },
        }),
        pluginAppPolicyContext: createAccountAppPolicyContext({
          appId: "chatgpt_meetings",
          appName: "ChatGPT Meetings",
          allowDestructiveActions: true,
          destructiveApprovalMode: "auto",
        }),
      },
    },
    {
      name: "declines live connector elicitations that only match display names",
      request: {
        requestParams: buildConnectorPluginApprovalElicitation({
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            source: "connector",
            connector_name: "Google Calendar",
            tool_title: "create_event",
          },
        }),
        pluginAppPolicyContext: createConnectorAppPolicyContext({ allowDestructiveActions: true }),
      },
    },
    {
      name: "declines live connector elicitations with mismatched app and connector ids",
      request: {
        requestParams: buildConnectorPluginApprovalElicitation({
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            source: "connector",
            app_id: "other-app",
            connector_id: "connector_google_calendar",
            connector_name: "Google Calendar",
            tool_title: "create_event",
          },
        }),
        pluginAppPolicyContext: createConnectorAppPolicyContext({ allowDestructiveActions: true }),
      },
    },
    {
      name: "declines plugin app elicitations that are missing active turn correlation",
      request: {
        requestParams: buildPluginApprovalElicitation({ turnId: null }),
        pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
      },
    },
    {
      name: "declines plugin app elicitations with ambiguous server ownership",
      request: {
        requestParams: buildPluginApprovalElicitation({
          serverName: "shared-mcp",
          _meta: { codex_approval_kind: "mcp_tool_call" },
        }),
        pluginAppPolicyContext: createPluginAppPolicyContext({
          allowDestructiveActions: true,
          apps: [
            {
              appId: "calendar-app-1",
              mcpServerNames: ["shared-mcp"],
            },
            {
              appId: "calendar-app-2",
              mcpServerNames: ["shared-mcp"],
            },
          ],
        }),
      },
    },
    {
      name: "declines plugin-scoped elicitations when policy context is missing",
      request: {
        requestParams: buildPluginApprovalElicitation(),
        getActiveMcpToolCall: (server: string) => ({
          id: "active",
          server,
          tool: "create",
          arguments: {},
          pluginId: "google-calendar@fixture",
        }),
      },
    },
    {
      name: "declines plugin app elicitations with unmappable schemas",
      request: {
        requestParams: buildPluginApprovalElicitation({
          requestedSchema: {
            type: "object",
            properties: {
              template: {
                type: "string",
                enum: ["simple", "detailed"],
              },
            },
            required: ["template"],
          },
        }),
        pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
      },
    },
    {
      name: "declines connector-id plugin app elicitations without object properties",
      request: {
        requestParams: buildConnectorPluginApprovalElicitation({
          requestedSchema: { type: "object" },
        }),
        pluginAppPolicyContext: createConnectorAppPolicyContext({ allowDestructiveActions: true }),
      },
    },
  ])("$name", async ({ request }) => {
    const result = await handleCodexAppServerElicitationRequest(request);
    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expectNoApproval();
  });

  it.each([false, true])(
    "accepts safely mapped plugin app elicitations only while the turn remains active (aborted: %s)",
    async (aborted) => {
      const controller = new AbortController();
      if (aborted) {
        controller.abort("permission-change");
      }
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildPluginApprovalElicitation(),
        pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
        signal: controller.signal,
      });

      expect(result).toEqual({
        action: aborted ? "cancel" : "accept",
        content: aborted ? null : { approve: "allow_once" },
        _meta: null,
      });
      expectNoApproval();
    },
  );

  it("routes approvals for account-connected apps through the configured policy", async () => {
    mockApprovalDecision("plugin:approval-meetings", "allow-once");

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation({
        message: "Allow ChatGPT Meetings to import a meeting?",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          source: "connector",
          connector_id: "chatgpt_meetings",
          connector_name: "ChatGPT Meetings",
          tool_title: "import_meeting",
        },
      }),
      pluginAppPolicyContext: createAccountAppPolicyContext({
        appId: "chatgpt_meetings",
        appName: "ChatGPT Meetings",
        allowDestructiveActions: true,
        destructiveApprovalMode: "auto",
      }),
    });

    expect(result).toEqual({ action: "accept", content: null, _meta: null });
    expect(approvalRequest()).toMatchObject({
      allowedDecisions: ["allow-once", "deny"],
      title: "Allow ChatGPT Meetings to import a meeting?",
    });
  });

  it("does not expose allow-always for auto plugin session-only persistence", async () => {
    mockApprovalDecision("plugin:approval-calendar-session", "allow-once");

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation({
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          source: "connector",
          connector_id: "connector_google_calendar",
          connector_name: "Google Calendar",
          persist: ["session"],
          tool_title: "create_event",
        },
        requestedSchema: buildApprovalElicitation("Approve this app action").requestedSchema,
      }),
      pluginAppPolicyContext: createConnectorAppPolicyContext({
        allowDestructiveActions: true,
        destructiveApprovalMode: "auto",
      }),
    });

    expect(result).toEqual({ action: "accept", content: { approve: "allow_once" }, _meta: null });
    expect(approvalRequest()).toMatchObject({
      allowedDecisions: ["allow-once", "deny"],
    });
  });

  it.each([
    { mode: "auto", allowed: true, persist: undefined },
    { mode: "ask", allowed: false, persist: undefined },
    { mode: "auto", allowed: false, persist: [] },
  ] as const)(
    "maps explicit native plugin persistence under $mode policy (allowed $allowed)",
    async ({ mode, allowed, persist }) => {
      mockApprovalDecision("plugin:approval-native-form", "allow-always");
      const context = createPluginAppPolicyContext({
        allowDestructiveActions: true,
        destructiveApprovalMode: mode,
      });
      const pluginId = "google-calendar@openai-curated";
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: buildPluginApprovalElicitation({
          ...(persist ? { _meta: approvalMeta({ persist: [...persist] }) } : {}),
          requestedSchema: objectSchema(
            {
              decision: { type: "string", enum: ["allow_once", "allow_always", "deny"] },
            },
            ["decision"],
          ),
        }),
        pluginAppPolicyContext: {
          ...context,
          nativeMcp: { plugins: [{ ...context.apps["google-calendar-app"]!, pluginId }] },
        },
        getActiveMcpToolCall: (server) => ({
          id: "active",
          server,
          tool: "create",
          arguments: {},
          pluginId,
        }),
      });
      expect(approvalRequest().allowedDecisions).toEqual(
        allowed ? ["allow-once", "allow-always", "deny"] : ["allow-once", "deny"],
      );
      expect(result).toEqual({
        action: "accept",
        content: { decision: allowed ? "allow_always" : "allow_once" },
        _meta: null,
      });
    },
  );

  it("maps unexpected allow-always decisions to one-shot for ask plugin policy", async () => {
    mockApprovalDecision("plugin:approval-calendar-unexpected-always", "allow-always");

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation({
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          source: "connector",
          connector_id: "connector_google_calendar",
          connector_name: "Google Calendar",
          persist: ["session", "always"],
          tool_title: "create_event",
        },
      }),
      pluginAppPolicyContext: createConnectorAppPolicyContext({
        allowDestructiveActions: true,
        destructiveApprovalMode: "ask",
      }),
    });

    expect(approvalRequest()).toMatchObject({
      allowedDecisions: ["allow-once", "deny"],
    });
    expect(result).toEqual({ action: "accept", content: null, _meta: null });
  });

  it("fails closed when auto plugin approval routing is unavailable", async () => {
    requestApproval.mockResolvedValueOnce({
      id: "plugin:approval-calendar-unavailable",
      decision: null,
    });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation(),
      pluginAppPolicyContext: createConnectorAppPolicyContext({
        allowDestructiveActions: true,
        destructiveApprovalMode: "auto",
      }),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(waitForApproval).not.toHaveBeenCalled();
  });

  it("cancels auto plugin app approvals when the turn aborts", async () => {
    const abortController = new AbortController();
    requestApproval.mockResolvedValueOnce({ id: "plugin:approval-calendar-abort" });
    waitForApproval.mockImplementationOnce(() => {
      abortController.abort(new Error("turn stopped"));
      return new Promise(() => {});
    });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation(),
      pluginAppPolicyContext: createConnectorAppPolicyContext({
        allowDestructiveActions: true,
        destructiveApprovalMode: "auto",
      }),
      signal: abortController.signal,
    });

    expect(result).toEqual({ action: "cancel", content: null, _meta: null });
  });

  it("routes permitted native app calls for consent under destructive denial", async () => {
    mockApprovalDecision("plugin:read-consent", "deny");
    const requestParams = buildConnectorPluginApprovalElicitation({
      message: "Allow Google Calendar to read an event?",
    });
    requestParams._meta.tool_title = "read_event";
    const result = await handleCodexAppServerElicitationRequest({
      requestParams,
      pluginAppPolicyContext: createPluginAppPolicyContext({
        allowDestructiveActions: false,
        apps: [{ appId: "connector_google_calendar", mcpServerNames: [] }],
      }),
    });

    expect(result).toEqual({ action: "decline", content: null, _meta: null });
    expect(approvalRequest()).toMatchObject({
      title: "Allow Google Calendar to read an event?",
      allowedDecisions: ["allow-once", "deny"],
    });
  });

  it("matches a connector approval to the admitted Apps SDK identity", async () => {
    const suffix = "0123456789abcdef0123456789abcdef";
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildConnectorPluginApprovalElicitation({
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          source: "connector",
          app_id: `asdk_app_${suffix}`,
          connector_id: `connector_${suffix}`,
          connector_name: "Google Calendar",
          tool_title: "create_event",
        },
      }),
      pluginAppPolicyContext: createPluginAppPolicyContext({
        allowDestructiveActions: true,
        apps: [{ appId: `connector_${suffix}`, mcpServerNames: [] }],
      }),
    });
    expect(result?.action).toBe("accept");
    expectNoApproval();
  });

  it("does not answer plugin app elicitations for a different active turn", async () => {
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildPluginApprovalElicitation({ turnId: "turn-2" }),
      pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
    });

    expect(result).toBeUndefined();
    expectNoApproval();
  });

  it("keeps unrelated MCP approval elicitations on the existing approval bridge", async () => {
    mockApprovalDecision("plugin:approval-unrelated", "allow-once");

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: buildCurrentCodexApprovalElicitation(),
      pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: true }),
    });

    expect(result).toEqual({ action: "accept", content: null, _meta: null });
    expectApprovalRoundtrip();
  });

  it("ignores unscoped approval elicitations without the active thread id", async () => {
    const { turnId, serverName, mode, message, _meta, requestedSchema } =
      buildCurrentCodexApprovalElicitation();
    const result = await routeCodexAppServerElicitationRequest({
      requestParams: { turnId, serverName, mode, message, _meta, requestedSchema },
      paramsForRun: createParams(),
      ...codexTestTurnIds(),
    });

    expect(result).toEqual({ kind: "not-mine" });
    expectNoApproval();
  });

  it("maps allow-always decisions onto persistent approval metadata when offered", async () => {
    mockApprovalDecision("plugin:approval-2", "allow-always");
    const request = buildApprovalElicitation();
    Object.assign(request.requestedSchema.properties, {
      other: { type: "string", title: "Approval scope", enum: ["always"], default: "always" },
      includePrivateData: { type: "boolean", default: true },
    });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams: request,
    });

    expect(result).toEqual({
      action: "accept",
      content: { approve: "allow_once", persist: "always" },
      _meta: { persist: "always" },
    });
    expect(approvalRequest()).toMatchObject({
      allowedDecisions: ["allow-once", "allow-always", "deny"],
    });
  });

  it.each([
    { hints: ["session", "always"], choice: "Allow and don't ask me again", persist: "always" },
    { hints: "session", choice: "Allow for this session", persist: "session" },
    { hints: [], choice: "Allow once", persist: undefined },
  ])(
    "matches the MCP approval enum to $persist persistence",
    async ({ hints, choice, persist }) => {
      mockApprovalDecision("plugin:enum", "allow-always");
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: {
          ...buildApprovalElicitation(),
          _meta: { codex_approval_kind: "mcp_tool_call", persist: hints },
          requestedSchema: objectSchema(
            {
              approval: {
                type: "string",
                enum: [
                  "Allow once",
                  "Allow for this session",
                  "Allow and don't ask me again",
                  "Cancel",
                ],
              },
            },
            ["approval"],
          ),
        },
      });
      expect(result).toEqual({
        action: "accept",
        content: { approval: choice },
        _meta: persist ? { persist } : null,
      });
    },
  );

  it("keeps contradictory persistence values out of custom approval responses", async () => {
    mockApprovalDecision("plugin:approval-conflicting-durations", "allow-always");
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: {
        ...buildApprovalElicitation(),
        requestedSchema: objectSchema(
          {
            approval: {
              type: "string",
              enum: ["allow_once", "deny"],
              enumNames: ["Allow once", "Always allow"],
            },
            persist: { type: "string", enum: ["session"], enumNames: ["Always"] },
          },
          ["approval"],
        ),
      },
    });
    expect(result).toEqual({
      action: "accept",
      content: { approval: "allow_once" },
      _meta: null,
    });
    expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
  });

  it("keeps required approval fields at one call when they have no shared persistent scope", async () => {
    mockApprovalDecision("plugin:approval-mixed-required", "allow-always");
    const result = await handleCodexAppServerElicitationRequest({
      requestParams: {
        ...buildApprovalElicitation(),
        requestedSchema: objectSchema(
          {
            approve: { type: "string", enum: ["allow_once", "allow_always"] },
            decision: { type: "string", enum: ["allow_once", "deny"] },
          },
          ["approve", "decision"],
        ),
      },
    });
    expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(result).toEqual({
      action: "accept",
      content: { approve: "allow_once", decision: "allow_once" },
      _meta: null,
    });
  });

  it.each([
    { value: "allow_always", label: "Allow for this session" },
    { value: "custom_approval", label: "Custom approval" },
  ])(
    "does not combine ambiguous approval choice $value with persistent duration",
    async ({ value, label }) => {
      mockApprovalDecision("plugin:approval-ambiguous-duration", "allow-always");
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: {
          ...buildApprovalElicitation(),
          requestedSchema: objectSchema(
            {
              decision: {
                type: "string",
                enum: ["allow_once", value, "deny"],
                enumNames: ["Allow once", label, "Deny"],
              },
              duration: { type: "string", enum: ["once", "always"] },
            },
            ["decision", "duration"],
          ),
        },
      });
      expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(result).toEqual({
        action: "accept",
        content: { decision: "allow_once", duration: "once" },
        _meta: null,
      });
    },
  );

  it.each([true, false])(
    "offers only one-time consent for a one-call duration (required %s)",
    async (required) => {
      mockApprovalDecision("plugin:approval-one-time-duration", "allow-always");
      const result = await handleCodexAppServerElicitationRequest({
        requestParams: {
          ...buildApprovalElicitation(),
          requestedSchema: objectSchema(
            {
              decision: { type: "string", enum: ["allow_once", "deny"] },
              duration: { type: "string", enum: ["once"] },
            },
            required ? ["decision", "duration"] : ["decision"],
          ),
        },
      });
      expect(approvalRequest().allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(result).toEqual({
        action: "accept",
        content: { decision: "allow_once", duration: "once" },
        _meta: null,
      });
    },
  );

  it("does not inherit persist defaults for one-time approvals", async () => {
    mockApprovalDecision("plugin:approval-5", "allow-once");

    const requestParams = buildApprovalElicitation();
    Object.assign(requestParams.requestedSchema.properties.persist, { default: "always" });

    const result = await handleCodexAppServerElicitationRequest({
      requestParams,
    });

    expect(result).toEqual({ action: "accept", content: { approve: "allow_once" }, _meta: null });
  });

  it("leaves an ordinary plugin-owned MCP form to the ordinary input bridge", async () => {
    const result = await routeCodexAppServerElicitationRequest({
      requestParams: {
        ...codexTestTurnIds(),
        serverName: "google-calendar-mcp",
        _meta: { app_id: "google-calendar-app" },
        mode: "form",
        message: "Choose a calendar",
        requestedSchema: objectSchema(
          { calendar: { type: "string", enum: ["work", "personal"] } },
          ["calendar"],
        ),
      },
      paramsForRun: createParams(),
      ...codexTestTurnIds(),
      pluginAppPolicyContext: createPluginAppPolicyContext({ allowDestructiveActions: false }),
    });

    expect(result).toEqual({ kind: "not-mine" });
    expectNoApproval();
  });
});
