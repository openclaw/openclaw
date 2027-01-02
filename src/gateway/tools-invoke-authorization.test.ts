import { expectDefined } from "@openclaw/normalization-core";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { resolveTurnToolSurface } from "../agents/agent-tools.turn-authority.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { callGatewayTool, readGatewayToolOperatorScopes } from "../agents/tools/gateway.js";
import { resolveGenerateAction } from "../agents/tools/media-tool-shared.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyBySenderConfig } from "../config/types.tools.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { linkOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import type * as GatewayCall from "./call.js";
import { STARTUP_UNAVAILABLE_GATEWAY_METHODS } from "./methods/core-method-policy.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "./openclaw-id/tunnel-principal.js";
import { expectRpcFailure, expectRpcSuccess } from "./rpc-frame.test-support.js";
import { gatewayProfile } from "./server/client-fixtures.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { handleToolsInvokeHttpRequest } from "./tools-invoke-http.js";
import {
  createToolsInvokeHttpTestServer,
  withToolsInvokeTestState,
} from "./tools-invoke-http.test-support.js";
import { invokeGatewayTool } from "./tools-invoke-shared.js";

type FixtureTool = Pick<AnyAgentTool, "name" | "parameters"> &
  Partial<Pick<AnyAgentTool, "label" | "description">> & {
    execute: (...args: Parameters<AnyAgentTool["execute"]>) => Promise<unknown>;
  };
const runtime = vi.hoisted(() => {
  const execute = vi.fn(async () => ({ ok: true }));
  return {
    cfg: {} as OpenClawConfig,
    authorize: vi.fn(),
    beforeHook: vi.fn(async ({ params }: { params: Record<string, unknown> }) => ({
      blocked: false as const,
      params,
    })),
    createTools: vi.fn<() => Promise<FixtureTool[]>>(async () =>
      ["session_status", "plugin_doctor"].map((name) => ({
        name,
        parameters: { type: "object", properties: {} },
        execute,
      })),
    ),
    execute,
    callGateway: vi.fn(async () => ({ ok: true })),
  };
});

vi.mock("../config/config.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
// mock-isolation: Observe transport fallbacks without opening a Gateway connection.
vi.mock("./call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GatewayCall>()),
  callGateway: runtime.callGateway,
}));
vi.mock("./auth.js", () => ({ authorizeHttpGatewayConnect: runtime.authorize }));
// mock-isolation: Keep execution inert while exercising HTTP and WebSocket authorization.
vi.mock("../agents/openclaw-tools.js", () => ({ createOpenClawToolsAsync: runtime.createTools }));
vi.mock("../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: runtime.beforeHook,
}));

let sharedPort = 0;
const server = createToolsInvokeHttpTestServer({ handleToolsInvoke: handleToolsInvokeHttpRequest });

beforeAll(async () => {
  sharedPort = await server.listen();
});

afterAll(() => server.close());
afterEach(() => memorySessionActorOwners.reset());

beforeEach(() => {
  vi.clearAllMocks();
  server.resetContext();
  runtime.cfg = { agents: { entries: { main: {} } } };
  runtime.authorize.mockResolvedValue({ ok: true, method: "token" });
});

const postToolsInvoke = async (body: Record<string, unknown>, scopes = "operator.write") =>
  await fetch(`http://127.0.0.1:${sharedPort}/tools/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-openclaw-scopes": scopes },
    body: JSON.stringify(body),
  });

it.each(["HTTP", "WebSocket"])(
  "binds admitted scopes during direct %s tool preparation and execution",
  async (transport) => {
    await withToolsInvokeTestState({ label: "direct-tool-authority" }, async () => {
      const scopes = ["operator.write"];
      const observed: Array<readonly string[] | undefined> = [];
      runtime.beforeHook.mockImplementationOnce(async ({ params }) => {
        observed.push(readGatewayToolOperatorScopes());
        return { blocked: false as const, params };
      });
      runtime.execute.mockImplementationOnce(async () => {
        observed.push(readGatewayToolOperatorScopes());
        return { ok: true };
      });
      const input = { name: "session_status" };
      if (transport === "HTTP") {
        runtime.authorize.mockResolvedValueOnce({ ok: true, method: "none" });
        const response = await postToolsInvoke(input, scopes.join(","));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true });
      } else {
        const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
          buildRequestContext: () => ({ getRuntimeConfig: () => runtime.cfg }),
        });
        await dispatcher.dispatch(
          { type: "req", id: "direct-tool-authority", method: "tools.invoke", params: input },
          createOperatorWsClient({ scopes }),
        );
        expectRpcSuccess(await awaitResponseFrame("direct-tool-authority"), { ok: true });
      }
      expect(observed).toEqual([scopes, scopes]);
      expect(readGatewayToolOperatorScopes()).toBeUndefined();
    });
  },
);

it.each(["list", "get", "runs"])(
  "keeps the host-system %s read lifecycle through tools.invoke and blocks management",
  async (action) => {
    await withToolsInvokeTestState({ label: "scoped-system-tool" }, async () => {
      runtime.cfg.gateway = { tools: { allow: ["automations"] } };
      const source: AnyAgentTool = {
        name: "automations",
        label: "Automations",
        description: "Read and manage automations",
        parameters: Type.Object({ action: Type.String() }),
        execute: vi.fn(async () => ({
          content: [{ type: "text" as const, text: "scoped read" }],
          details: {},
        })),
      };
      const { tools } = resolveTurnToolSurface({
        turnTools: [source],
        ownerOnlyDenied: new Set([source.name]),
        hostSystemTurn: true,
      });
      runtime.createTools.mockResolvedValueOnce(tools).mockResolvedValueOnce(tools);
      const call = (requestedAction: string) =>
        invokeGatewayTool({
          cfg: runtime.cfg,
          input: { name: source.name, args: { action: requestedAction } },
          senderIsOwner: true,
          toolCallIdPrefix: "rpc",
        });

      expect(await call(action)).toMatchObject({
        ok: true,
        status: 200,
        result: { content: [{ type: "text", text: "scoped read" }] },
      });
      expect(runtime.beforeHook).toHaveBeenCalledOnce();
      expect(await call("add")).toMatchObject({
        ok: false,
        status: 403,
        error: { type: "tool_call_blocked" },
      });
      expect(runtime.beforeHook).toHaveBeenCalledTimes(2);
      expect(source.execute).toHaveBeenCalledOnce();
    });
  },
);

it("validates HTTP argument objects after authentication and preserves omitted defaults", async () => {
  await withToolsInvokeTestState({ label: "http-tool-arguments" }, async () => {
    runtime.authorize.mockResolvedValueOnce({ ok: false, reason: "token_mismatch" });
    const unauthorized = await postToolsInvoke({ tool: "plugin_doctor", args: [] });
    expect(unauthorized.status).toBe(401);
    await unauthorized.arrayBuffer();

    for (const args of [[], ["unexpected"], null, "unexpected", 0, false]) {
      const response = await postToolsInvoke({ tool: "plugin_doctor", args });
      expect(response.status, JSON.stringify(args)).toBe(400);
      expect(await response.json()).toEqual({
        ok: false,
        error: { type: "invalid_request", message: "tools.invoke args must be an object" },
      });
    }
    expect(runtime.createTools).not.toHaveBeenCalled();
    expect(runtime.beforeHook).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();

    for (const args of [undefined, {}, { value: "preserved" }]) {
      const response = await postToolsInvoke({ tool: "plugin_doctor", args });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true });
      expect(runtime.beforeHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ params: args ?? {} }),
      );
    }
    expect(runtime.execute).toHaveBeenCalledTimes(3);
  });
});

it("passes a top-level action to union tools without overwriting a nested action", async () => {
  await withToolsInvokeTestState({ label: "tool-actions" }, async () => {
    const status = Type.Object({ action: Type.String() });
    const legacy = Type.Object({ to: Type.String() });
    const union = Type.Union([status, legacy]);
    const invoke = async (
      parameters: FixtureTool["parameters"],
      args: Record<string, string>,
      expected: Record<string, string>,
    ) => {
      runtime.createTools.mockResolvedValueOnce([
        {
          name: "plugin_doctor",
          parameters,
          execute: async (_id, params) => ({ content: [], details: params }),
        },
      ]);
      const response = await postToolsInvoke({ name: "plugin_doctor", action: "status", args });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        result: { content: [], details: expected },
      });
      expect(runtime.beforeHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ params: expected }),
      );
    };
    const target = { to: "explicit-recipient" };
    await invoke(union, target, { ...target, action: "status" });
    await invoke(union, { action: "inspect" }, { action: "inspect" });
    await invoke(status, {}, { action: "status" });
    await invoke(legacy, target, target);
  });
});

it.each([undefined, "", "   ", 42, null])(
  "preserves an optional tool's default for action %j",
  async (action) => {
    await withToolsInvokeTestState({ label: "default-tool-action" }, async () => {
      runtime.createTools.mockResolvedValueOnce([
        {
          name: "plugin_doctor",
          parameters: Type.Object({ action: Type.Optional(Type.String()), prompt: Type.String() }),
          execute: async (_id, params) => ({
            content: [],
            details: resolveGenerateAction(asNonArrayRecord(params)),
          }),
        },
      ]);
      const args = { prompt: "A tree" };
      const response = await postToolsInvoke({ name: "plugin_doctor", action, args });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ result: { details: "generate" } });
      expect(runtime.beforeHook).toHaveBeenCalledWith(expect.objectContaining({ params: args }));
    });
  },
);

it.each([
  { action: " ", union: false },
  { action: 42, union: false },
  { action: " ", union: true },
  { action: 42, union: true },
  { action: null, union: true },
])(
  "rejects invalid top-level action $action before execution (union=$union)",
  async ({ action, union }) => {
    await withToolsInvokeTestState({ label: "invalid-tool-action" }, async () => {
      const explicit = Type.Object({ action: Type.String() });
      runtime.createTools.mockResolvedValueOnce([
        {
          name: "plugin_doctor",
          parameters: union ? Type.Union([explicit, Type.Object({ to: Type.String() })]) : explicit,
          execute: runtime.execute,
        },
      ]);
      const response = await postToolsInvoke({
        name: "plugin_doctor",
        action,
        args: { to: "explicit-recipient" },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { type: "invalid_request" } });
      expect(runtime.beforeHook).not.toHaveBeenCalled();
      expect(runtime.execute).not.toHaveBeenCalled();
    });
  },
);

it.each(["HTTP", "WebSocket"] as const)(
  "reports a gated tool as blocked before hooks over %s",
  async (transport) => {
    await withToolsInvokeTestState({ label: "turn-refused-tool" }, async () => {
      const source: AnyAgentTool = {
        name: "session_status",
        label: "Session status",
        description: "Read session status",
        parameters: Type.Object({}),
        execute: vi.fn(async () => ({
          content: [{ type: "text" as const, text: "executed" }],
          details: {},
        })),
      };
      const refusal = "This tool is unavailable for this turn.";
      const tool = markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(source, gateAgentToolExecution(source, refusal)),
      );
      runtime.createTools.mockResolvedValueOnce([tool]);
      const input = { name: tool.name };
      if (transport === "HTTP") {
        const response = await postToolsInvoke(input);
        expect(response.status).toBe(403);
        expectRpcFailure(await response.json(), { type: "tool_call_blocked", message: refusal });
      } else {
        const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
          buildRequestContext: () => ({ getRuntimeConfig: () => runtime.cfg }),
        });
        await dispatcher.dispatch(
          { type: "req", id: "turn-refused-tool", method: "tools.invoke", params: input },
          createOperatorWsClient({ scopes: ["operator.write"] }),
        );
        const response = await awaitResponseFrame("turn-refused-tool");
        expectRpcSuccess(response, { ok: false, error: { code: "forbidden", message: refusal } });
        expect(response).not.toHaveProperty("payload.requiresApproval");
      }
      expect(runtime.beforeHook).not.toHaveBeenCalled();
      expect(source.execute).not.toHaveBeenCalled();
    });
  },
);

describe("per-person tool rules", () => {
  const bob = gatewayProfile("bob", "Bob Example");
  const shared = gatewayProfile(GATEWAY_OWNER_PROFILE_ID);
  const deny = { deny: ["session_status"] };
  const allow = { allow: ["session_status"] };
  it.each<{
    rules: GroupToolPolicyBySenderConfig;
    person: typeof bob | undefined;
    owner?: boolean;
    ok: boolean;
  }>([
    { rules: { "id:bob": deny }, person: bob, ok: false },
    { rules: { "name:Bob Example": deny }, person: bob, ok: false },
    { rules: { "*": deny, "id:bob": allow }, person: bob, ok: true },
    { rules: { "*": deny, "id:alice": allow }, person: bob, ok: false },
    { rules: { "channel:telegram:bob": allow, "id:bob": deny }, person: bob, ok: false },
    { rules: { "channel:webchat:bob": deny }, person: bob, ok: false },
    { rules: { "id:bob": deny }, person: undefined, ok: true },
    { rules: { "*": deny }, person: shared, ok: true },
    { rules: { "*": deny }, person: bob, owner: true, ok: true },
  ])("applies $rules to $person (owner=$owner)", async ({ rules, person, owner, ok }) => {
    await withToolsInvokeTestState({ label: "person-tool-rules" }, async () => {
      runtime.cfg = { ...runtime.cfg, tools: { toolsBySender: rules } };
      const outcome = await invokeGatewayTool({
        cfg: runtime.cfg,
        input: { name: "session_status", sessionKey: "agent:main:main" },
        messageChannel: "telegram",
        authenticatedUserProfile: person,
        senderIsOwner: owner ?? false,
        operatorScopes: ["operator.write"],
        toolCallIdPrefix: "http",
      });
      expect(outcome.ok).toBe(ok);
      expect(runtime.execute).toHaveBeenCalledTimes(ok ? 1 : 0);
    });
  });

  it.each([
    { inheritedToolDeny: [], ok: true },
    { inheritedToolDeny: ["plugin_doctor"], ok: false },
  ])(
    "keeps a helper chat's inherited limits for a signed-in person: $inheritedToolDeny",
    async ({ inheritedToolDeny, ok }) => {
      await withToolsInvokeTestState({ label: "person-helper-limits" }, async () => {
        const sessionKey = "agent:main:subagent:limited-helper";
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: "limited-helper",
            updatedAt: 1,
            spawnedBy: "agent:main:main",
            spawnDepth: 1,
            inheritedToolPolicyVersion: 1,
            inheritedToolDeny,
          },
        );
        const outcome = await invokeGatewayTool({
          cfg: runtime.cfg,
          input: { name: "plugin_doctor", sessionKey },
          authenticatedUserProfile: bob,
          operatorScopes: ["operator.write"],
          toolCallIdPrefix: "http",
        });
        expect(outcome.ok).toBe(ok);
        expect(runtime.execute).toHaveBeenCalledTimes(ok ? 1 : 0);
      });
    },
  );
});

const bob = {
  profileId: "bob",
  displayName: "Bob",
  avatarRevision: "test",
  hasAvatar: false,
  updatedAt: 1,
};

it.each([
  { parent: "telegram:group:-100123", profile: bob, ok: false },
  { parent: "telegram:group:-100123", profile: undefined, ok: false },
  {
    parent: "telegram:group:-100123",
    profile: { ...bob, profileId: GATEWAY_OWNER_PROFILE_ID },
    ok: false,
  },
  { parent: "telegram:group:-100123", profile: bob, senderIsOwner: true, ok: true },
  { parent: "telegram:group:-100123", profile: undefined, senderIsOwner: true, ok: true },
  {
    parent: "telegram:group:-100123",
    profile: undefined,
    senderIsOwner: true,
    messageChannel: "webchat",
    ok: true,
  },
  { parent: "telegram:group:-100123", profile: bob, messageChannel: "webchat", ok: false },
  { parent: "telegram:group:-100123", profile: bob, saved: ["exec"], ok: false },
  { parent: "telegram:group:-100123", profile: undefined, saved: ["exec"], ok: false },
  {
    parent: "telegram:group:-100123",
    profile: bob,
    senderIsOwner: true,
    saved: ["exec"],
    ok: true,
  },
  {
    parent: "telegram:group:-100123",
    profile: bob,
    senderIsOwner: true,
    saved: ["plugin_doctor"],
    ok: false,
  },
  { parent: "telegram:direct:42", profile: undefined, saved: ["plugin_doctor"], ok: false },
  { parent: "telegram:direct:42", profile: bob, ok: true },
])(
  "applies the parent room's tool rules to a direct call in a child of $parent",
  async ({ parent, profile, senderIsOwner, messageChannel, saved, ok }) => {
    await withToolsInvokeTestState({ label: "parent-room" }, async () => {
      const sessionKey = "agent:main:subagent:older-helper";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "older-helper",
          updatedAt: 1,
          spawnedBy: `agent:main:${parent}`,
          spawnDepth: 1,
          ...(saved && { inheritedToolPolicyVersion: 1, inheritedToolDeny: saved }),
        },
      );
      const outcome = await invokeGatewayTool({
        cfg: {
          ...runtime.cfg,
          channels: {
            telegram: { groups: { "-100123": { tools: { deny: ["plugin_doctor"] } } } },
          },
        },
        input: { name: "plugin_doctor", sessionKey },
        authenticatedUserProfile: profile,
        senderIsOwner,
        messageChannel,
        operatorScopes: ["operator.write"],
        toolCallIdPrefix: "http",
      });
      expect(outcome.ok).toBe(ok);
      expect(runtime.execute).toHaveBeenCalledTimes(ok ? 1 : 0);
    });
  },
);

it("refuses tool execution when its memory session closes during the before-tool hook", async () => {
  await withToolsInvokeTestState({ label: "memory-tool-closure" }, async () => {
    const sessionKey = "agent:main:dashboard:incognito-tool-closure";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: "private-tool", updatedAt: 1, incognito: true },
    );
    runtime.beforeHook.mockImplementationOnce(async ({ params }) => {
      memorySessionActorOwners.reset();
      return { blocked: false, params };
    });
    const response = await postToolsInvoke({ name: "session_status", sessionKey });
    expect(response.status).toBe(500);
    expectRpcFailure(await response.json(), { message: "tool execution failed" });
    expect(runtime.beforeHook).toHaveBeenCalledOnce();
    expect(runtime.execute).not.toHaveBeenCalled();
  });
});

describe("WebSocket tools.invoke waits for Gateway startup", () => {
  it.each([
    { caller: "operator socket", admittedRun: false },
    { caller: "tool inside an admitted run", admittedRun: true },
  ])("WebSocket startup refusal for $caller", async ({ admittedRun }) => {
    await withToolsInvokeTestState({ label: "startup-tool-ws" }, async () => {
      const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
        buildRequestContext: () => ({
          getRuntimeConfig: () => runtime.cfg,
          unavailableGatewayMethods: new Set(STARTUP_UNAVAILABLE_GATEWAY_METHODS),
        }),
      });
      const dispatch = () =>
        dispatcher.dispatch(
          {
            type: "req",
            id: "startup-tool",
            method: "tools.invoke",
            params: { name: "session_status" },
          },
          createOperatorWsClient({ scopes: ["operator.write"] }),
        );
      await (admittedRun
        ? withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: "agent:main:main",
              operationalRunInstance: { instanceId: "startup-run-instance", runId: "startup-run" },
            },
            dispatch,
          )
        : dispatch());
      const response = await awaitResponseFrame("startup-tool");
      if (admittedRun) {
        expect(response).toMatchObject({ ok: true, payload: { ok: true } });
        expect(runtime.execute).toHaveBeenCalledOnce();
      } else {
        expectRpcFailure(response, {
          code: "UNAVAILABLE",
          message: "tools.invoke unavailable during gateway startup",
          retryable: true,
        });
        expect(runtime.beforeHook).not.toHaveBeenCalled();
        expect(runtime.execute).not.toHaveBeenCalled();
      }
    });
  });
});

describe.each(["HTTP", "WebSocket"] as const)(
  "standalone role authorization over %s",
  (transport) => {
    type RoleCase = {
      sessionKey?: string;
      toolName?: string;
      sandbox?: "required";
      stored?: boolean;
      incognito?: boolean;
      admin?: boolean;
      system?: boolean;
      expectedError?: string;
    };
    const sandboxCase = (sessionKey?: string, options: RoleCase = {}): RoleCase => ({
      sessionKey,
      sandbox: "required",
      ...options,
    });
    const missingSandbox = (sessionKey?: string, toolName?: string) =>
      sandboxCase(sessionKey, { toolName, expectedError: "requires a sandboxed session" });
    const memoryKey = "agent:main:dashboard:incognito-tools";
    const memoryCase = sandboxCase(memoryKey, { stored: true, incognito: true });
    const cases: Record<string, RoleCase> = {
      "denies out-of-role session creation": {
        sessionKey: "agent:blocked:missing",
        expectedError: 'did not start a session with agent "blocked"',
      },
      "plugin provenance": missingSandbox("agent:main:missing", "plugin_doctor"),
      "main-alias provenance": missingSandbox("main"),
      "omitted-target provenance": missingSandbox(),
      "authorized missing session": { sessionKey: "main" },
      "owned sandbox session": sandboxCase("agent:main:guest-session", { stored: true }),
      "non-admin memory-session owner": {
        ...memoryCase,
        expectedError: `Incognito session "${memoryKey}" was not found.`,
      },
      "memory-session admin": { ...memoryCase, admin: true },
      "sessionless system call": sandboxCase("agent:blocked:missing", { system: true }),
    };

    it.each(Object.entries(cases))("%s", async (_label, testCase) => {
      const stateOptions = { label: "standalone-tool-role", prepareProfileCatalog: true };
      await withToolsInvokeTestState(stateOptions, async () => {
        const email = "standalone-operator@example.test";
        const profile = ensureProfileForEmail(email);
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        const role = (admin: boolean): GatewayOperatorRoleDefinition => ({
          sessions: { others: admin ? "write" : "view" },
          agents: admin ? "*" : ["main"],
          scopes: [admin ? "operator.admin" : "operator.write"],
          sandbox: testCase.sandbox,
        });
        runtime.cfg = {
          agents: {
            defaults: { sandbox: { mode: "off" } },
            entries: {
              main: {},
              ...(testCase.sessionKey?.startsWith("agent:blocked:") ? { blocked: {} } : {}),
            },
          },
          session: { mainKey: "primary" },
          gateway: {
            roles: {
              default: "guest",
              definitions: { guest: role(false), admin: role(true) },
            },
          },
        };
        if (testCase.admin) {
          setUserProfileRole(profile.id, "admin");
        }
        if (testCase.stored) {
          const sessionKey = expectDefined(testCase.sessionKey, "stored fixture session key");
          const entry: InternalSessionEntry = {
            sessionId: "standalone-guest-session",
            updatedAt: 1,
            visibility: "shared",
            createdActor: { type: "human", source: "profile", id: profile.id },
            sandbox: "required",
            ...(testCase.incognito ? { incognito: true } : {}),
          };
          await upsertSessionEntryCore({ agentId: "main", sessionKey }, entry);
        }
        const input = {
          name: testCase.toolName ?? "session_status",
          ...(testCase.sessionKey ? { sessionKey: testCase.sessionKey } : {}),
        };
        const expectedOutcome = testCase.expectedError
          ? { ok: false, error: { message: expect.stringContaining(testCase.expectedError) } }
          : { ok: true };
        const scopes = testCase.admin ? ["operator.admin"] : ["operator.write"];
        if (transport === "HTTP") {
          runtime.authorize.mockResolvedValue(
            testCase.system
              ? { ok: true, method: "token" }
              : { ok: true, method: "trusted-proxy", user: email },
          );
          const response = await postToolsInvoke(input, scopes.join(","));
          expect(response.status).toBe(testCase.expectedError ? 403 : 200);
          expect(await response.json()).toMatchObject(expectedOutcome);
        } else {
          const client = createOperatorWsClient({ scopes });
          client.connect.device = {
            id: "standalone-reviewer",
            publicKey: "test",
            signature: "test",
            signedAt: 1,
            nonce: "test",
          };
          if (testCase.system) {
            client.internal = { operatorRoleActor: { kind: "system" } };
          } else {
            client.authenticatedUserProfile = {
              profileId: profile.id,
              displayName: profile.displayName,
              avatarRevision: "test-avatar",
              hasAvatar: false,
              updatedAt: profile.updatedAt,
            };
          }
          const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
            buildRequestContext: () => ({ getRuntimeConfig: () => runtime.cfg }),
          });
          await dispatcher.dispatch(
            { type: "req", id: "standalone-tool", method: "tools.invoke", params: input },
            client,
          );
          const response = await awaitResponseFrame("standalone-tool");
          if (testCase.incognito && testCase.expectedError) {
            expect(response).toMatchObject({
              ok: false,
              payload: undefined,
              error: { code: "INVALID_REQUEST", message: testCase.expectedError },
            });
          } else {
            expect(response).toMatchObject({ ok: true, payload: expectedOutcome });
          }
        }
        const deniedBeforeHook = Boolean(testCase.expectedError);
        expect(runtime.beforeHook).toHaveBeenCalledTimes(deniedBeforeHook ? 0 : 1);
        expect(runtime.execute).toHaveBeenCalledTimes(testCase.expectedError ? 0 : 1);
        if (!testCase.expectedError && transport === "WebSocket") {
          expect(runtime.beforeHook).toHaveBeenCalledWith(
            expect.objectContaining({
              ctx: expect.objectContaining({ approvalReviewerDeviceId: "standalone-reviewer" }),
            }),
          );
        }
      });
    });
  },
);

it.each([false, true])(
  "keeps the settled send result boundary (revoked=%s)",
  async (revokeCaller) => {
    const expectedStatus = revokeCaller ? 500 : 200;
    await withToolsInvokeTestState({ label: "standalone-tool-creation" }, async () => {
      const sessionKey = "agent:main:outbound-first-contact";
      let callerCurrent = true;
      runtime.createTools.mockResolvedValueOnce([
        {
          name: "message",
          label: "Message",
          description: "Message result fixture",
          parameters: Type.Object({ action: Type.String() }),
          execute: async () => {
            await upsertSessionEntryCore(
              { agentId: "main", sessionKey },
              {
                sessionId: "outbound-created-session",
                updatedAt: 1,
              },
            );
            callerCurrent = !revokeCaller;
            return {
              content: [{ type: "text", text: "private tool result" }],
              details: {
                messageDelivery: {
                  status: "settled",
                  partialDelivery: false,
                  createdThreadIds: [],
                },
              },
            };
          },
        } satisfies AnyAgentTool,
      ]);
      const input = { name: "message", sessionKey, args: { action: "send" } };
      if (revokeCaller) {
        const outcome = await invokeGatewayTool({
          cfg: runtime.cfg,
          input,
          senderIsOwner: true,
          toolCallIdPrefix: "http",
          assertInvocationCurrent: () => {
            if (!callerCurrent) {
              throw new Error("caller credentials revoked");
            }
          },
        });
        expect(outcome).toMatchObject({ ok: false, status: expectedStatus });
        expect(JSON.stringify(outcome)).not.toContain("private tool result");
        return;
      }
      const response = await postToolsInvoke(input);
      expect(response.status).toBe(expectedStatus);
      const body = await response.text();
      expect(body.includes("private tool result")).toBe(expectedStatus === 200);
    });
  },
);

it.each([false, true])(
  "refuses sandbox-required profile standalone tools without a default role (stored=%s)",
  async (stored) => {
    await withToolsInvokeTestState(
      { label: "member-standalone-sandbox", prepareProfileCatalog: true },
      async () => {
        const profile = ensureProfileForEmail("member-admin-sandbox@example.test");
        setUserProfileRole(profile.id, "isolated");
        const principal = {
          kind: "member" as const,
          peerKey: "iroh:required-admin",
          accountId: "required-admin",
          role: "display-only",
        };
        linkOpenClawIdUserProfile(
          { profileId: profile.id, accountId: principal.accountId, email: null },
          {},
        );
        setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
        runtime.cfg = {
          gateway: {
            openclawId: { enabled: true },
            roles: {
              definitions: {
                isolated: {
                  sessions: { others: "view" },
                  agents: "*",
                  scopes: ["operator.admin"],
                  sandbox: "required",
                },
              },
            },
          },
        };
        setRuntimeConfigSnapshot(runtime.cfg);
        setOpenClawIdTunnelPrincipalLookup(() => principal);
        try {
          const sessionKey = "agent:main:host-tool-target";
          if (stored) {
            await upsertSessionEntryCore(
              { agentId: "main", sessionKey },
              { sessionId: "host-target", updatedAt: 1 },
            );
          }
          const result = await invokeGatewayTool({
            cfg: runtime.cfg,
            input: { name: "session_status", sessionKey },
            openclawIdPrincipal: principal,
            operatorRoleActor: { kind: "operator", profileId: profile.id },
            operatorScopes: ["operator.admin"],
            senderIsOwner: true,
            toolCallIdPrefix: "http",
          });
          expect(result).toMatchObject({ ok: false, status: 403 });
          expect(JSON.stringify(result)).toContain("requires a sandboxed session");
          expect(runtime.execute).not.toHaveBeenCalled();
        } finally {
          setOpenClawIdTunnelPrincipalLookup(undefined);
          setOpenClawIdMemberAccountLookup(undefined);
        }
      },
    );
  },
);

it.each([
  { scopes: ["operator.write"], refused: true },
  { scopes: ["operator.admin"], refused: false },
])("limits a tool's own Gateway calls to the caller's $scopes", async ({ scopes, refused }) => {
  await withToolsInvokeTestState({ label: "standalone-tool-gateway-request" }, async () => {
    const relay = vi.fn<(outcome: string) => void>();
    runtime.createTools.mockResolvedValueOnce([
      {
        name: "session_status",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          await callGatewayTool(
            "node.invoke",
            {},
            { nodeId: "workstation", command: "browser.proxy", idempotencyKey: "relay" },
            { scopes: ["operator.admin"] },
          ).then(
            () => relay("relayed"),
            (error: unknown) => relay(String(error)),
          );
          return { ok: true };
        },
      },
    ]);
    const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
      buildRequestContext: () => ({
        getRuntimeConfig: () => runtime.cfg,
        trackExecution: (run: () => unknown) => run(),
      }),
    });
    await dispatcher.dispatch(
      { type: "req", id: "tool-relay", method: "tools.invoke", params: { name: "session_status" } },
      createOperatorWsClient({ scopes }),
    );
    expect(await awaitResponseFrame("tool-relay")).toMatchObject({ ok: true });
    expect(relay).toHaveBeenCalledExactlyOnceWith(
      refused
        ? expect.stringContaining("missing scope: operator.admin")
        : expect.not.stringContaining("missing scope"),
    );
    expect(runtime.callGateway).not.toHaveBeenCalled();
  });
});
