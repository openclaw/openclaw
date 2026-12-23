import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { markAcpTurnActive } from "../../../acp/control-plane/active-turns.js";
import type { AcpInitializeSessionInput } from "../../../acp/control-plane/manager.types.js";
import { testing as acpRuntimeRegistryTesting } from "../../../acp/runtime/registry.js";
import { createExecutionIdentityAdmissionToken } from "../../../audit/execution-identity-admission.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.shared.js";
import { getLoadedChannelPluginForRead } from "../../../channels/plugins/registry-loaded.js";
import type { ChannelPlugin } from "../../../channels/plugins/types.public.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { AgentDefaultsConfig } from "../../../config/types.agent-defaults.js";
import type { AgentEntryConfig } from "../../../config/types.agents.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { readAgentRuntimeExecutionLineage } from "../../../gateway/agent-runtime-execution-lineage.js";
import type { AgentRuntimeIdentity } from "../../../gateway/agent-runtime-identity-token.js";
import { readInProcessAgentRuntimeIdentity } from "../../../gateway/in-process-agent-runtime-identity.js";
import type { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugins.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import {
  registerSessionBindingAdapter,
  testing as sessionBindingServiceTesting,
  type SessionBindingAdapter,
  type SessionBindingPlacement,
} from "../../../infra/outbound/session-binding-service.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../../../state/continuation-effect-ledger.js";
import { runWithContinuationTurnContext } from "../../../state/continuation-turn-context-store.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../../test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import {
  createOperationalRunInstanceRef,
  type AdmittedRunOperatorAuthority,
} from "../../admitted-run-context.js";
import { reserveChildAdmissionSlot } from "../../child-admission.js";
import { expectRecordFields } from "../../subagent-test-fixtures.test-helpers.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import "./acp-spawn.registration-ownership.test-support.js";
import { registerAcpSpawnPolicyTests } from "./acp-spawn-policy.test-support.js";
import { createAcpSpawnSessionBinding as createSessionBinding } from "./acp-spawn-store.test-support.js";
import { withParentExecutionIdentity } from "./execution-identity-spawn-context.js";
import {
  expectAcceptedAcpSpawn as expectAcceptedSpawn,
  expectFailedAcpSpawn as expectFailedSpawn,
  expectRegisteredSubagentRun,
  firstMockCall,
  latestMockCall,
} from "./subagent-spawn.test-helpers.js";
import { testing as spawnTesting } from "./subagent-spawn.test-support.js";

function createDefaultSpawnConfig(): OpenClawConfig {
  return {
    acp: { enabled: true, backend: "acpx", allowedAgents: ["codex"] },
    agents: { defaults: { subagents: { allowAgents: ["codex"], maxSpawnDepth: 2 } } },
    session: {
      mainKey: "main",
      scope: "per-sender",
      threadBindings: { enabled: true, spawnSessions: true },
    },
  };
}

const hoisted = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
  sessionBindingBindMock: vi.fn(),
  initializeSessionMock: vi.fn(),
  startAcpSpawnParentStreamRelayMock: vi.fn(),
  loadSessionStoreMock: vi.fn(),
  readAcpResumeSessionOwnerMock: vi.fn(),
  resolveStorePathMock: () => "/tmp/codex-sessions.json",
  cleanupFailedAcpSpawnMock: vi.fn(),
  closeRuntimeOnFailureMock: vi.fn(),
  registerSubagentRunMock: vi.fn(),
  countActiveRunsForSessionMock: vi.fn(),
  getSubagentRunMock: vi.fn(),
  upsertSessionEntryMock: vi.fn(),
  normalizeChannelIdMock: vi.fn((channelId: string) => channelId.trim().toLowerCase() || null),
  state: { cfg: createDefaultSpawnConfig() },
}));

// mock-isolation: Spawn admission uses the synthetic manager, not a live ACP session.
vi.mock("../../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({ initializeSession: hoisted.initializeSessionMock }),
}));

vi.mock("../../../acp/control-plane/spawn.js", () => ({
  cleanupFailedAcpSpawn: hoisted.cleanupFailedAcpSpawnMock,
}));

vi.mock("../../../acp/runtime/session-meta-resume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../acp/runtime/session-meta-resume.js")>()),
  readAcpResumeSessionOwner: (params: unknown) => hoisted.readAcpResumeSessionOwnerMock(params),
}));

vi.mock("../../../channels/plugins/index.js", () => ({
  getChannelPlugin: (channelId: string) => getLoadedChannelPluginForRead(channelId),
  getLoadedChannelPlugin: (channelId: string) => getLoadedChannelPluginForRead(channelId),
  normalizeChannelId: hoisted.normalizeChannelIdMock,
}));

vi.mock("../../../channels/plugins/registry.js", () => ({
  getChannelPlugin: (channelId: string) => getLoadedChannelPluginForRead(channelId),
  getLoadedChannelPlugin: (channelId: string) => getLoadedChannelPluginForRead(channelId),
  normalizeChannelId: hoisted.normalizeChannelIdMock,
}));

vi.mock("../../../config/sessions/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/paths.js")>()),
  resolveSessionStorePathCore: hoisted.resolveStorePathMock,
}));

vi.mock("../../../config/sessions/session-accessor.js", async () => {
  const { createAcpSpawnStoreMocks } = await import("./acp-spawn-store.test-support.js");
  return createAcpSpawnStoreMocks(hoisted).accessor;
});

vi.mock("../../../config/sessions/session-entry-read-runtime.js", async () => {
  const { createAcpSpawnStoreMocks } = await import("./acp-spawn-store.test-support.js");
  return createAcpSpawnStoreMocks(hoisted).readRuntime;
});

vi.mock("../../../gateway/session-utils-store-worker.js", async () => {
  const { createAcpSpawnStoreMocks } = await import("./acp-spawn-store.test-support.js");
  return createAcpSpawnStoreMocks(hoisted).workerLookup;
});

// mock-isolation: This fixture owns its config; do not read operator configuration.
vi.mock("../../../config/config.js", () => ({ getRuntimeConfig: () => hoisted.state.cfg }));

// mock-isolation: Capture Gateway calls without connecting to an operator Gateway.
vi.mock("../../../gateway/call.js", () => ({ callGateway: hoisted.callGatewayMock }));

// mock-isolation: Keep captured requester identity with the fixture's synthetic session store.
vi.mock("../../../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: async (agentId: string, sessionKey: string) => ({
    agentId,
    sessionKey,
    sessionId: "original-requester",
    generation: "test",
  }),
}));

vi.mock("./acp-spawn-parent-stream.js", () => ({
  startAcpSpawnParentStreamRelay: hoisted.startAcpSpawnParentStreamRelayMock,
}));

vi.mock("../registry/subagent-registry.js", () => ({
  countActiveRunsForSession: hoisted.countActiveRunsForSessionMock,
  registerSubagentRun: hoisted.registerSubagentRunMock,
}));

// mock-isolation: This ACP admission fixture owns its synthetic registry inventory.
vi.mock("../registry/subagent-registry-read.js", () => ({
  getSubagentSessionListRunByChildSessionKey: hoisted.getSubagentRunMock,
}));

const { spawnAcpDirect } = await import("./acp-spawn.js");
type SpawnRequest = Parameters<typeof spawnAcpDirect>[0];
type SpawnContext = Parameters<typeof spawnAcpDirect>[1];

function replaceSpawnConfig(next: OpenClawConfig): void {
  const current = hoisted.state.cfg as Record<string, unknown>;
  for (const key of Object.keys(current)) {
    delete current[key];
  }
  Object.assign(current, next);
}

function configureSubagentDefaults(
  subagents: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["subagents"],
): void {
  const agents = (hoisted.state.cfg.agents ??= {});
  const defaults = (agents.defaults ??= {});
  Object.assign((defaults.subagents ??= {}), subagents);
}

const acpAgent = (agent = "codex", backend?: string): AgentEntryConfig => ({
  runtime: { type: "acp", acp: { agent, ...(backend ? { backend } : {}) } },
});
const gpt = "openai/gpt-5.4";
const opaqueModel = "harness-only[context=272k,reasoning=medium,fast=false]";
type RuntimeCase = [
  string,
  Partial<AgentEntryConfig>,
  Partial<AgentDefaultsConfig>,
  { model?: string; thinking?: ThinkLevel },
  ThinkLevel?,
];

function expectRegisteredRun(expected: Parameters<typeof expectRegisteredSubagentRun>[1]) {
  expectRegisteredSubagentRun(hoisted.registerSubagentRunMock, expected, {
    assertCurrent: undefined,
  });
}

function registerBindingAdapter(
  channel: string,
  accountId = "default",
  placements: SessionBindingPlacement[] = ["current", "child"],
): void {
  registerSessionBindingAdapter({
    channel,
    accountId,
    capabilities: { bindSupported: true, unbindSupported: true, placements },
    bind: async (input) => await hoisted.sessionBindingBindMock(input),
    listBySession: () => [],
    resolveByConversation: () => null,
    unbind: async () => [],
  });
}

function gatewayResponse(method?: string) {
  return method === "agent"
    ? { runId: "run-1" }
    : method === "sessions.patch" || method === "sessions.delete"
      ? { ok: true }
      : {};
}

type BindingInput = Parameters<NonNullable<SessionBindingAdapter["bind"]>>[0];

function bindingMetadata(input: BindingInput, agentId: string, webhookId?: string) {
  return {
    boundBy: typeof input.metadata?.boundBy === "string" ? input.metadata.boundBy : "system",
    agentId,
    ...(webhookId ? { webhookId } : {}),
  };
}

function mockConversationBinding(channel: string, agentId = "codex"): void {
  hoisted.sessionBindingBindMock.mockImplementationOnce(async (input: BindingInput) =>
    createSessionBinding({
      targetSessionKey: input.targetSessionKey,
      conversation: { ...input.conversation, channel },
      metadata: bindingMetadata(input, agentId),
    }),
  );
}

function createRelayHandle(disposal: Promise<void> = Promise.resolve()) {
  return { dispose: vi.fn(() => disposal), notifyStarted: vi.fn() };
}

function spawn(
  request: Partial<SpawnRequest> = {},
  context: SpawnContext = { agentSessionKey: "agent:main:main" },
) {
  return spawnAcpDirect({ task: "Investigate flaky tests", agentId: "codex", ...request }, context);
}
function mockAgentDispatch(dispatch: () => unknown) {
  hoisted.callGatewayMock.mockImplementation(async ({ method }: { method?: string }) =>
    method === "agent" ? dispatch() : gatewayResponse(method),
  );
}
function configureAgents(entries: NonNullable<OpenClawConfig["agents"]>["entries"]) {
  hoisted.state.cfg.agents = { ...hoisted.state.cfg.agents, entries };
}
function channelContext(
  agentChannel: string,
  agentTo: string,
  overrides: Partial<SpawnContext>,
): SpawnContext {
  return {
    agentSessionKey: "agent:main:main",
    agentChannel,
    agentTo,
    agentAccountId: "default",
    ...overrides,
  };
}

const requesterContext: SpawnContext = {
  agentSessionKey: "agent:main:telegram:direct:6098642967",
  agentChannel: "telegram",
  agentAccountId: "default",
  agentTo: "telegram:6098642967",
  agentThreadId: "1",
};

async function workspaceFixture(agent: string, exists: boolean) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-spawn-"));
  const mainWorkspace = path.join(workspaceRoot, "main");
  const targetWorkspace = path.join(workspaceRoot, "claude-code");
  await fs.mkdir(mainWorkspace, { recursive: true });
  if (exists) {
    await fs.mkdir(targetWorkspace, { recursive: true });
  }
  hoisted.state.cfg.acp = {
    ...hoisted.state.cfg.acp,
    allowedAgents: agent === "codex" ? [agent] : ["codex", agent],
  };
  hoisted.state.cfg.agents = {
    entries: {
      main: { workspace: mainWorkspace },
      ...(agent === "codex" ? {} : { [agent]: { workspace: targetWorkspace } }),
    },
  };
  return { workspaceRoot, mainWorkspace, targetWorkspace };
}

function gatewayRequests(): Array<{ method?: string; params?: Record<string, unknown> }> {
  return hoisted.callGatewayMock.mock.calls.map(
    (call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> },
  );
}

function gatewayRequest(method: string): { method?: string; params?: Record<string, unknown> } {
  const request = gatewayRequests().find((candidate) => candidate.method === method);
  if (!request) {
    throw new Error(`Expected gateway request for ${method}`);
  }
  return request;
}

function expectGatewayMethodNotCalled(method: string): void {
  expect(gatewayRequests().some((request) => request.method === method)).toBe(false);
}

function expectInitializeSessionFields(expected: Record<string, unknown>): Record<string, unknown> {
  return expectRecordFields(
    firstMockCall(hoisted.initializeSessionMock, "session initialization")[0],
    expected,
  );
}

function expectThreadDelivery(
  conversation: Record<string, unknown>,
  delivery: Record<string, unknown>,
) {
  expect(latestMockCall(hoisted.sessionBindingBindMock, "session bind")[0]).toMatchObject({
    placement: "child",
    conversation,
  });
  expect(gatewayRequest("agent").params).toMatchObject({
    deliver: true,
    channel: conversation.channel,
    ...delivery,
  });
}

function configureChannelBindings(channel: string, accountId?: string, defaultAccount?: string) {
  const threadBindings = { enabled: true, spawnSessions: true };
  hoisted.state.cfg.channels = {
    ...hoisted.state.cfg.channels,
    [channel]: {
      threadBindings,
      ...(defaultAccount ? { defaultAccount } : {}),
      ...(accountId ? { accounts: { [accountId]: { threadBindings } } } : {}),
    },
  };
}

function installBindingPlugin(plugin: ChannelPlugin, placements?: SessionBindingPlacement[]) {
  setActivePluginRegistry(createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]));
  registerBindingAdapter(plugin.id, "default", placements);
}

function enableLineCurrentConversationBindings(): void {
  configureChannelBindings("line");
  installBindingPlugin(createChannelTestPluginBase({ id: "line" }), ["current"]);
}

function mockSessionStore(entries: Record<string, SessionEntry> = {}) {
  hoisted.loadSessionStoreMock.mockReset().mockImplementation(
    () =>
      new Proxy(entries, {
        get(target, prop) {
          if (typeof prop === "string" && prop.includes(":acp:")) {
            return { sessionId: "sess-123", updatedAt: Date.now() };
          }
          return typeof prop === "string" ? target[prop] : undefined;
        },
      }),
  );
}

function configureParentDelivery(sessionKey: string, envelope: Partial<SessionEntry> = {}) {
  mockSessionStore({
    [sessionKey]: {
      sessionId: "parent-sess-1",
      updatedAt: Date.now(),
      ...envelope,
      delivery: normalizeSessionDeliveryState({
        context: { channel: "discord", to: "channel:parent-channel", accountId: "default" },
      }),
    },
  });
  return {
    agentSessionKey: sessionKey,
    agentChannel: "discord",
    agentAccountId: "default",
    agentTo: "channel:parent-channel",
  };
}

const activeAcpTurnReleases: Array<() => void> = [];

function trackActiveAcpTurn(sessionKey: string, ownerSessionKey: string) {
  activeAcpTurnReleases.push(
    expectDefined(
      markAcpTurnActive({ agentId: "codex", sessionKey, ownerSessionKey }),
      "active ACP fixture turn",
    ),
  );
}

describe("spawnAcpDirect", () => {
  it.each([
    { requested: "reviewer", allowed: ["main"], owner: "reviewer", denied: true },
    { requested: undefined, allowed: ["main"], owner: "reviewer", denied: true },
    { requested: "reviewer", allowed: ["main", "reviewer"], owner: "reviewer", denied: false },
    { requested: "codex", allowed: ["main"], owner: "main", denied: false },
  ])(
    "admits the configured ACP owner before effects ($requested, denied=$denied)",
    async ({ requested, allowed, owner, denied }) => {
      configureAgents({ main: {}, reviewer: acpAgent() });
      hoisted.state.cfg.acp = { ...hoisted.state.cfg.acp, defaultAgent: "reviewer" };
      const operatorAuthority: AdmittedRunOperatorAuthority = {
        profileId: "operator",
        canonicalIdentity: { profileId: "operator" },
        scopes: ["operator.admin"],
        grant: {
          owner: true,
          automations: "manage",
          skillAuthoring: true,
          questionReplace: true,
          commands: "all",
        },
        rolePolicy: { sessionAccessCap: "write", sandboxRequired: false, agents: allowed },
      };
      const result = await withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: "agent:main:main", operatorAuthority },
        () => spawn({ agentId: requested, mode: "run" }),
      );
      if (denied) {
        expect(result).toMatchObject({
          status: "forbidden",
          errorCode: "agent_forbidden",
          error: expect.stringContaining("does not include this agent"),
        });
        expect(hoisted.upsertSessionEntryMock).not.toHaveBeenCalled();
        expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
        expectGatewayMethodNotCalled("agent");
      } else {
        expectAcceptedSpawn(result);
        expectInitializeSessionFields({ agentId: owner, agent: "codex" });
      }
    },
  );

  it.each([
    { agent: "codex", exists: true, denied: false },
    { agent: "claude-code", exists: true, denied: false },
    { agent: "claude-code", exists: false, denied: false },
    { agent: "claude-code", exists: true, denied: true },
  ])(
    "resolves $agent workspace access (exists=$exists, denied=$denied)",
    async ({ agent, exists, denied }) => {
      const workspace = await workspaceFixture(agent, exists);
      const access = denied
        ? vi
            .spyOn(fs, "access")
            .mockRejectedValueOnce(
              Object.assign(new Error("permission denied"), { code: "EACCES" }),
            )
        : undefined;
      const rawHarness = agent === "codex";
      const owner = rawHarness ? "main" : agent;
      try {
        const result = await spawn({ agentId: agent, mode: "run" });
        if (denied) {
          expect(result).toEqual({
            status: "error",
            errorCode: "cwd_resolution_failed",
            error: "permission denied",
          });
          expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
          return;
        }
        const { childSessionKey } = expectAcceptedSpawn(result);
        expect(childSessionKey).toMatch(new RegExp(`^agent:${owner}:acp:`));
        expectInitializeSessionFields({
          agentId: owner,
          agent,
          cwd: rawHarness
            ? workspace.mainWorkspace
            : exists
              ? workspace.targetWorkspace
              : undefined,
          sessionKey: childSessionKey,
        });
        if (rawHarness) {
          expectRegisteredRun({ childSessionKey, childAgentId: "main", requesterAgentId: "main" });
        }
      } finally {
        access?.mockRestore();
        await fs.rm(workspace.workspaceRoot, { recursive: true, force: true });
      }
    },
  );

  it("resumes through the configured ACP owner and backend", async () => {
    configureAgents({ reviewer: acpAgent("codex", "fallback") });
    const resumeSessionId = "fixture-resume";
    hoisted.readAcpResumeSessionOwnerMock.mockResolvedValue({
      sessionKey: "agent:reviewer:acp:owned",
      entry: { sessionId: "sess-owned", updatedAt: 100, spawnedBy: "agent:main:main" },
    });
    expectAcceptedSpawn(await spawn({ agentId: "reviewer", resumeSessionId }));
    const expected = { agentId: "reviewer", backendId: "fallback", resumeSessionId };
    expect(hoisted.readAcpResumeSessionOwnerMock).toHaveBeenCalledWith(
      expect.objectContaining({ ...expected, runtimeAgentId: "codex" }),
    );
    expectInitializeSessionFields({ ...expected, agent: "codex" });
  });

  registerAcpSpawnPolicyTests({
    spawn: spawnAcpDirect,
    state: hoisted.state,
    initializeSessionMock: hoisted.initializeSessionMock,
    upsertSessionEntryMock: hoisted.upsertSessionEntryMock,
    callGatewayMock: hoisted.callGatewayMock,
    readAcpResumeSessionOwnerMock: hoisted.readAcpResumeSessionOwnerMock,
    countActiveRunsForSessionMock: hoisted.countActiveRunsForSessionMock,
  });

  beforeEach(() => {
    setActivePluginRegistry(createTestRegistry());
    acpRuntimeRegistryTesting.resetAcpRuntimeBackendsForTests();
    replaceSpawnConfig(createDefaultSpawnConfig());
    hoisted.cleanupFailedAcpSpawnMock.mockReset().mockResolvedValue(undefined);
    hoisted.closeRuntimeOnFailureMock.mockReset().mockResolvedValue(undefined);
    hoisted.countActiveRunsForSessionMock.mockReset().mockReturnValue(0);
    hoisted.getSubagentRunMock.mockReset().mockReturnValue(null);
    hoisted.upsertSessionEntryMock
      .mockReset()
      .mockImplementation(async (_scope: unknown, patch: Partial<SessionEntry>) => ({
        ...patch,
        sessionId: patch.sessionId ?? "sess-123",
        updatedAt: patch.updatedAt ?? Date.now(),
      }));

    hoisted.callGatewayMock
      .mockReset()
      .mockImplementation(async (args: { method?: string }) => gatewayResponse(args.method));

    hoisted.initializeSessionMock
      .mockReset()
      .mockImplementation(async (args: AcpInitializeSessionInput) => ({
        closeRuntimeOnFailure: hoisted.closeRuntimeOnFailureMock,
        sessionEntry: { sessionId: "sess-123", updatedAt: Date.now() },
        meta: {
          backend: "acpx",
          agent: args.agent,
          ...(args.cwd ? { runtimeOptions: { cwd: args.cwd } } : {}),
        },
      }));

    hoisted.sessionBindingBindMock.mockReset().mockImplementation(async (input: BindingInput) =>
      createSessionBinding({
        targetSessionKey: input.targetSessionKey,
        conversation: {
          channel: "discord",
          accountId: input.conversation.accountId,
          conversationId: "child-thread",
          parentConversationId: "parent-channel",
        },
        metadata: bindingMetadata(input, "codex", "wh-1"),
      }),
    );
    sessionBindingServiceTesting.resetSessionBindingAdaptersForTests();
    registerBindingAdapter("discord");
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockImplementation(() => createRelayHandle());
    hoisted.readAcpResumeSessionOwnerMock.mockReset().mockReturnValue(undefined);
    mockSessionStore();
  });

  afterEach(() => {
    for (const release of activeAcpTurnReleases.splice(0)) {
      release();
    }
    setActivePluginRegistry(createTestRegistry());
    acpRuntimeRegistryTesting.resetAcpRuntimeBackendsForTests();
    sessionBindingServiceTesting.resetSessionBindingAdaptersForTests();
  });

  it("forwards ACP lineage with unsupported external native actions and the exact parent token", async () => {
    const parentToken = createExecutionIdentityAdmissionToken("parent-run", {
      contextId: "parent-context",
      executionId: "parent-execution",
    });
    replaceSpawnConfig({
      ...createDefaultSpawnConfig(),
      logging: { audit: { enabled: true, executionIdentity: true } },
    });
    const operationalRunInstance = createOperationalRunInstanceRef("parent-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    let capturedIdentity: AgentRuntimeIdentity | undefined;
    spawnTesting.setDepsForTest({
      hasInProcessGatewayContext: () => true,
      dispatchGatewayMethodInProcess: async <T>(
        _method: string,
        _params: Record<string, unknown>,
        options?: NonNullable<Parameters<typeof dispatchGatewayMethodInProcess>[2]>,
      ) => {
        capturedIdentity = readInProcessAgentRuntimeIdentity(options);
        return { runId: "acp-child-run" } as T;
      },
    });

    try {
      const result = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:telegram:direct:6098642967",
          operationalRunInstance,
          executionIdentityToken: parentToken,
        },
        () => spawn({ mode: "run" }, withParentExecutionIdentity(requesterContext, parentToken)),
      );

      expectAcceptedSpawn(result);
      expect(capturedIdentity?.executionIdentity).toBe(parentToken);
      expect(readAgentRuntimeExecutionLineage(capturedIdentity?.sessionSpawnContext)).toMatchObject(
        {
          relation: "sessions_spawn",
          requesterRef: "agent:main:telegram:direct:6098642967",
          controllerRef: "agent:main:telegram:direct:6098642967",
          externalNativeActions: "unsupported",
          runtimeAssuranceRefs: ["spawn-runtime:acp"],
        },
      );
    } finally {
      releaseAgentRunDelegatedAuthority(authority);
      spawnTesting.setDepsForTest();
    }
  });

  it("refuses an unknown resume ID before creating a child", async () => {
    const result = await spawn({ resumeSessionId: "unknown" });
    expect(result).toMatchObject({ status: "forbidden", errorCode: "resume_forbidden" });
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
  });

  it("strips an inherited OpenClaw auth profile before ACP initialization", async () => {
    configureSubagentDefaults({ model: "openai/gpt-5.6-luna@openai:test-profile" });
    expectAcceptedSpawn(await spawn());
    const initInput = expectInitializeSessionFields({ agent: "codex" });
    expect(initInput.runtimeOptions).toEqual(
      expect.objectContaining({ model: "openai/gpt-5.6-luna" }),
    );
  });

  it("rejects an explicit OpenClaw auth profile for ACP runtimes", async () => {
    const result = await spawn({ model: "openai/gpt-5.6-luna@openai:test-profile" });

    expect(result.status).toBe("error");
    expect(result).toHaveProperty(
      "error",
      "ACP model overrides cannot select OpenClaw auth profiles; configure credentials in the ACP runtime instead.",
    );
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it.each<RuntimeCase>([
    ["explicit max", {}, { subagents: { thinking: "low" } }, { thinking: "max" }, "max"],
    ["opaque harness model", { model: opaqueModel }, {}, { model: opaqueModel }],
  ])("resolves ACP runtime options: %s", async (_name, agent, defaults, expected, thinking) => {
    hoisted.state.cfg.agents = {
      entries: { "codex-acp": { ...acpAgent(), ...agent } },
      defaults: {
        model: gpt,
        ...defaults,
        subagents: {
          allowAgents: ["codex"],
          maxSpawnDepth: 2,
          ...defaults?.subagents,
        },
      },
    };
    expectAcceptedSpawn(await spawn({ agentId: "codex-acp", thinking }));
    expectInitializeSessionFields({
      agent: "codex",
      backendId: "acpx",
      thinkingExplicit: thinking !== undefined,
      runtimeOptions: expected,
    });
  });

  it("caps configured ACP runtime timeout without shortening spawn tracking", async () => {
    configureSubagentDefaults({ runTimeoutSeconds: 172_800 });

    const result = await spawn({});

    expectAcceptedSpawn(result);
    expect(result).toHaveProperty("runTimeoutSeconds", 172_800);
    expectInitializeSessionFields({ agent: "codex", runtimeOptions: { timeoutSeconds: 86_400 } });
    const agentCall = gatewayRequest("agent");
    expect(agentCall?.params?.timeout).toBe(172_800);
  });

  it("rejects OpenClaw config agent ids when runtime=acp targets a native agent", async () => {
    hoisted.state.cfg.agents = {
      entries: { pleres: {} },
      defaults: { subagents: { allowAgents: ["*"], maxSpawnDepth: 2 } },
    };

    const result = await spawn({ agentId: "pleres" });

    expectRecordFields(result, { status: "error", errorCode: "runtime_agent_mismatch" });
    expect(result).toHaveProperty(
      "error",
      'agentId "pleres" is an OpenClaw config agent, not an ACP harness. Use runtime="subagent" or omit runtime for OpenClaw config agents. Use runtime="acp" only with external ACP harness ids such as codex, claude, droid, gemini, or opencode, or configure agents.entries.*.runtime.type="acp" with runtime.acp.agent.',
    );
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    expectGatewayMethodNotCalled("agent");
  });

  it("forwards prepared image attachments through the gateway agent call", async () => {
    const imageBase64 = Buffer.from("png-bytes").toString("base64");
    expectAcceptedSpawn(
      await spawn({ attachments: [{ mediaType: "image/png", data: imageBase64 }] }),
    );
    const agentCall = gatewayRequest("agent");
    expect(agentCall?.params?.attachments).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: imageBase64 } },
    ]);
  });

  it("rejects ACP spawns that exceed subagent max depth", async () => {
    const result = await spawn(
      { mode: "run" },
      { ...requesterContext, agentSessionKey: "agent:main:subagent:parent:subagent:leaf" },
    );

    const failed = expectFailedSpawn(result, "forbidden");
    expect(failed.errorCode).toBe("subagent_policy");
    expect(failed.error).toContain("current depth: 2, max: 2");
  });

  it.each([1, 2])("counts a pending dispatch exactly once against cap %s", async (cap) => {
    configureSubagentDefaults({ maxChildrenPerAgent: cap });
    hoisted.countActiveRunsForSessionMock.mockImplementation(
      () => hoisted.registerSubagentRunMock.mock.calls.length,
    );
    if (cap === 2) {
      hoisted.getSubagentRunMock.mockImplementation((childSessionKey: string) =>
        hoisted.registerSubagentRunMock.mock.calls.some(
          ([run]) => run.childSessionKey === childSessionKey,
        )
          ? { childSessionKey, execution: { status: "running" } }
          : null,
      );
    }
    const entered = createDeferred();
    const release = createDeferred();
    const context = {
      ...requesterContext,
      agentSessionKey: "agent:main:subagent:parent",
      ...(cap === 1 ? { completionOwnerKey: "agent:main:main" } : {}),
    };
    let dispatchedRuns = 0;
    hoisted.callGatewayMock.mockImplementation(
      async (request: { method?: string; params?: { sessionKey?: string } }) => {
        if (request.method !== "agent") {
          return {};
        }
        const runNumber = ++dispatchedRuns;
        if (cap === 2) {
          trackActiveAcpTurn(
            expectDefined(request.params?.sessionKey, "dispatched child"),
            context.agentSessionKey,
          );
        }
        if (runNumber === 1) {
          entered.resolve();
          await release.promise;
        }
        return { runId: `acp-run-${runNumber}` };
      },
    );
    const first = spawn({ mode: "run" }, context);
    try {
      await entered.promise;
      const second = await spawn({ mode: "run" }, context);
      if (cap === 1) {
        expect(expectFailedSpawn(second, "forbidden")).toMatchObject({
          errorCode: "subagent_policy",
          error: expect.stringContaining("max active children for this session (1/1"),
        });
      } else {
        expectAcceptedSpawn(second);
      }
    } finally {
      release.resolve();
    }
    expectAcceptedSpawn(await first);
    expect(dispatchedRuns).toBe(cap);
    expect(hoisted.registerSubagentRunMock).toHaveBeenCalledTimes(cap);
  });

  it("counts unrelated active ACP turns separately from anonymous child reservations", async () => {
    configureSubagentDefaults({ maxChildrenPerAgent: 2 });
    trackActiveAcpTurn("agent:codex:acp:independent-task", "agent:main:subagent:parent");
    const controllerSessionKey = "agent:main:subagent:parent";
    const pendingNativeChild = reserveChildAdmissionSlot({
      controllerSessionKey,
      resolveAdmission: () => ({ ok: true as const }),
    });
    if (!pendingNativeChild.ok) {
      throw new Error("Expected native child reservation");
    }

    try {
      const rejected = await spawn(
        { mode: "run" },
        { ...requesterContext, agentSessionKey: controllerSessionKey },
      );

      expect(expectFailedSpawn(rejected, "forbidden")).toMatchObject({
        errorCode: "subagent_policy",
        error: expect.stringContaining("max active children for this session (2/2"),
      });
      expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    } finally {
      pendingNativeChild.release();
    }
  });

  it("returns ACP child capacity after run registration fails", async () => {
    configureSubagentDefaults({ maxChildrenPerAgent: 1 });
    hoisted.registerSubagentRunMock.mockRejectedValueOnce(new Error("registry unavailable"));
    const context = { ...requesterContext, agentSessionKey: "agent:main:subagent:parent" };

    const failed = await spawn({ mode: "run" }, context);
    const replacement = await spawn({ mode: "run" }, context);

    expect(expectFailedSpawn(failed, "error")).toMatchObject({
      errorCode: "spawn_failed",
      error: expect.stringContaining("registry unavailable"),
    });
    expect(failed).toHaveProperty("runId", "run-1");
    expect(hoisted.cleanupFailedAcpSpawnMock).toHaveBeenCalledTimes(1);
    expectAcceptedSpawn(replacement);
    expect(hoisted.registerSubagentRunMock).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "enforces the registry with wildcard allowlist (configured=%s)",
    async (configured) => {
      hoisted.state.cfg.acp = {
        ...hoisted.state.cfg.acp,
        allowedAgents: configured ? ["codex", "writer"] : [],
      };
      hoisted.state.cfg.agents = {
        ...hoisted.state.cfg.agents,
        entries: { main: { subagents: { allowAgents: ["*"] } } },
      };
      const result = await spawn(
        { mode: "run", agentId: "writer" },
        { ...requesterContext, agentSessionKey: "agent:main:subagent:parent" },
      );
      if (configured) {
        expectAcceptedSpawn(result);
      } else {
        expect(expectFailedSpawn(result, "forbidden")).toMatchObject({
          errorCode: "subagent_policy",
          error: 'agentId "writer" is not in the configured agent registry (allowed: main)',
        });
      }
    },
  );

  it("rejects explicit ACP self-targets when the subagent allowlist excludes the requester", async () => {
    hoisted.state.cfg.acp = { ...hoisted.state.cfg.acp, allowedAgents: ["codex", "writer"] };
    configureSubagentDefaults({ allowAgents: ["writer"] });

    const result = await spawn(
      { mode: "run", agentId: "codex" },
      { ...requesterContext, agentSessionKey: "agent:codex:subagent:parent" },
    );

    const failed = expectFailedSpawn(result, "forbidden");
    expect(failed.errorCode).toBe("subagent_policy");
    expect(failed.error).toContain("agentId is not allowed");
  });

  it("refuses to hand the current conversation to a spawned worker", async () => {
    enableLineCurrentConversationBindings();
    const result = await spawn(
      { mode: "session", thread: true },
      channelContext("line", "U1234567890abcdef1234567890abcdef", {
        agentSessionKey: "agent:main:line:direct:U1234567890abcdef1234567890abcdef",
      }),
    );
    expect(result).toMatchObject({ status: "error", errorCode: "thread_binding_invalid" });
    expect(hoisted.sessionBindingBindMock).not.toHaveBeenCalled();
    expectGatewayMethodNotCalled("agent");
  });

  it("binds ACP sessions through the configured default account when accountId is omitted", async () => {
    configureChannelBindings("custom", "work", "work");
    registerBindingAdapter("custom", "work", ["child"]);
    mockConversationBinding("custom");

    const result = await spawn(
      { mode: "session", thread: true },
      channelContext("custom", "channel:123456", {
        agentSessionKey: "agent:main:custom:channel:123456",
        agentAccountId: undefined,
      }),
    );

    expect(result.status).toBe("accepted");
    expectThreadDelivery(
      { channel: "custom", accountId: "work", conversationId: "123456" },
      { to: "channel:123456", threadId: undefined, accountId: "work" },
    );
  });

  it.each(["bot-alpha", undefined])(
    "uses the owner's bound account for ACP thread spawn (%s)",
    async (agentId) => {
      const boundRoom = "!room:example.org";
      const ownerAgentId = agentId === "bot-alpha" ? "bot-alpha" : "reviewer";
      hoisted.state.cfg.channels = {
        matrix: {
          threadBindings: { enabled: true, spawnSessions: true },
          accounts: { "bot-alpha": {}, "bot-beta": {} },
        },
      };
      hoisted.state.cfg.acp = {
        ...hoisted.state.cfg.acp,
        defaultAgent: "reviewer",
        allowedAgents: ["codex", "bot-alpha"],
      };
      configureAgents({
        main: {},
        "bot-alpha": {},
        reviewer: acpAgent(),
      });
      hoisted.state.cfg.bindings = [
        {
          type: "route",
          agentId: ownerAgentId,
          match: {
            channel: "matrix",
            peer: { kind: "channel", id: boundRoom },
            accountId: "bot-alpha",
          },
        },
      ];
      registerBindingAdapter("matrix", "bot-alpha");
      registerBindingAdapter("matrix", "bot-beta");
      mockConversationBinding("matrix", ownerAgentId);

      const result = await spawn(
        { agentId, mode: "session", thread: true },
        channelContext("matrix", `room:${boundRoom}`, {
          agentSessionKey: "agent:main:matrix:room:requester",
          agentAccountId: "bot-beta",
        }),
      );

      expect(result.status).toBe("accepted");
      expectInitializeSessionFields({
        agentId: ownerAgentId,
        agent: agentId === "bot-alpha" ? "bot-alpha" : "codex",
      });
      expectThreadDelivery(
        { channel: "matrix", accountId: "bot-alpha", conversationId: boundRoom },
        { accountId: "bot-alpha", to: `room:${boundRoom}` },
      );
      expectRegisteredRun({
        requesterOrigin: expect.objectContaining({
          channel: "matrix",
          accountId: "bot-alpha",
          to: `room:${boundRoom}`,
        }),
      });
    },
  );

  it("rejects disallowed ACP agents", async () => {
    hoisted.state.cfg.acp = { enabled: true, backend: "acpx", allowedAgents: ["claudecode"] };
    expectRecordFields(await spawn(), { status: "forbidden" });
  });

  it("implicitly streams mode=run ACP spawns for subagent requesters without heartbeat configuration", async () => {
    const context = configureParentDelivery("agent:main:subagent:parent");
    const firstHandle = createRelayHandle(new Promise<void>(() => {}));
    const secondHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockReturnValueOnce(firstHandle)
      .mockReturnValueOnce(secondHandle);
    const accepted = expectAcceptedSpawn(await spawn({}, context));
    expect(accepted.mode).toBe("run");
    const agentCall = gatewayRequest("agent");
    expect(agentCall?.params).toMatchObject({
      deliver: false,
      channel: undefined,
      to: undefined,
      threadId: undefined,
    });
    expectRecordFields(hoisted.startAcpSpawnParentStreamRelayMock.mock.calls[0]?.[0], {
      parentSessionKey: "agent:main:subagent:parent",
      agentId: "codex",
      deliveryContext: { channel: "discord", to: "channel:parent-channel", accountId: "default" },
    });
    const dispatchOrder = expectDefined(
      hoisted.callGatewayMock.mock.invocationCallOrder[0],
      "dispatch order",
    );
    expect(hoisted.startAcpSpawnParentStreamRelayMock.mock.invocationCallOrder[0]).toBeLessThan(
      dispatchOrder,
    );
    expect(secondHandle.notifyStarted.mock.invocationCallOrder[0]).toBeGreaterThan(dispatchOrder);
    expect(firstHandle.notifyStarted).not.toHaveBeenCalled();
    expect(firstHandle.dispose).toHaveBeenCalledTimes(1);
    expect(secondHandle.notifyStarted).toHaveBeenCalledTimes(1);
  });

  it("does not implicitly stream for ACP requester sessions inside a subagent envelope", async () => {
    const context = configureParentDelivery("agent:main:acp:child", {
      spawnedBy: "agent:main:subagent:parent",
      spawnDepth: 1,
      subagentRole: "orchestrator",
      subagentControlScope: "children",
    });
    const accepted = expectAcceptedSpawn(await spawn({}, context));
    expect(accepted.mode).toBe("run");
    expect(hoisted.startAcpSpawnParentStreamRelayMock).not.toHaveBeenCalled();
  });

  it.each(["off", "all"] as const)(
    "preserves global requester ownership with sandbox mode %s",
    async (sandboxMode) => {
      replaceSpawnConfig({
        ...hoisted.state.cfg,
        agents: {
          ...hoisted.state.cfg.agents,
          ownership: "explicit",
          entries: { research: { sandbox: { mode: sandboxMode } }, ops: {} },
        },
        session: { ...hoisted.state.cfg.session, scope: "global" },
      });

      const result = await spawn(
        {},
        { agentSessionKey: "global", requesterAgentIdOverride: "research" },
      );

      if (sandboxMode === "all") {
        expect(expectFailedSpawn(result, "forbidden").error).toContain(
          "Sandboxed sessions cannot spawn ACP sessions",
        );
        expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
        expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
        return;
      }
      expectAcceptedSpawn(result);
      expectRegisteredRun({
        requesterSessionKey: "global",
        childSessionKey: expect.stringMatching(/^agent:research:acp:/),
        childAgentId: "research",
        requesterAgentId: "research",
      });
    },
  );

  it("disposes pre-registered parent relay when initial ACP dispatch fails", async () => {
    const relayHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock.mockReturnValueOnce(relayHandle);
    mockAgentDispatch(() => {
      throw new Error("agent dispatch failed");
    });

    const result = await spawn({ streamTo: "parent" });

    expect(expectFailedSpawn(result, "error").error).toContain("agent dispatch failed");
    expect(relayHandle.dispose).toHaveBeenCalledTimes(1);
    expect(relayHandle.notifyStarted).not.toHaveBeenCalled();
    expect(hoisted.cleanupFailedAcpSpawnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionEntry: expect.objectContaining({ sessionId: expect.any(String) }),
        closeRuntimeOnFailure: hoisted.closeRuntimeOnFailureMock,
      }),
    );
  });

  it("T2b_acp_spawn_refuses_before_setup_runtime_or_thread_bind", async () => {
    const tmpStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-t2b-acp-"));
    try {
      const db = openOpenClawAgentDatabase({
        env: { ...process.env, OPENCLAW_STATE_DIR: tmpStateDir },
        agentId: "main",
      }).db as import("node:sqlite").DatabaseSync;
      const now = Date.now();
      const seed = (entryId: string, rootId: string, turnId: string) =>
        db
          .prepare(
            `INSERT INTO agent_delivery_adoptions(
              entry_id, root_entry_id, source_record_id, origin_summary_json,
              adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
              execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
              agent_id, session_key, owner_lineage_id, recovery_principal_id,
              authority_epoch, adopted_session_id, adopted_lifecycle_revision,
              adopted_recipient_epoch, dispatch_target_session_id,
              dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
              transcript_event_seq, dispatch_state, adopted_at, updated_at
            ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
          )
          .run(entryId, rootId, `src-${entryId}`, turnId, turnId, now, now);

      seed("entry-acp-old", "root-acp", "T_ACP_OLD");
      claimContinuationEffectOperation(db, {
        opId: "op-acp-old",
        turnRunId: "T_ACP_OLD",
        entryIds: ["entry-acp-old"],
        rootEntryIds: ["root-acp"],
        effectKind: "child_spawn",
        conflictScopeKey: "acp:agent:main:acp:prev",
        payloadDigestSha256: computeEffectPayloadDigest({ prev: 1 }),
        payloadJson: '{"prev":1}',
        now,
      });
      seed("entry-acp-new", "root-acp", "T_ACP_NEW");

      const result = await runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_ACP_NEW",
          entryIds: ["entry-acp-new"],
          rootEntryIds: ["root-acp"],
        },
        () => spawn({}),
      );

      expect(expectFailedSpawn(result, "error").error).toContain("Continuation effect blocked");
      // Refused BEFORE initializeAcpSpawnRuntime, bindPreparedAcpThread, and gateway launch (all counts = 0)!
      expect(hoisted.initializeSessionMock).toHaveBeenCalledTimes(0);
      expect(hoisted.callGatewayMock).toHaveBeenCalledTimes(0);
    } finally {
      closeOpenClawAgentDatabasesForTest();
      await fs.rm(tmpStateDir, { recursive: true, force: true });
    }
  });

  it("C13_item5_acp_spawn_success_completes_op_confirmed_succeeded_and_turn_settles", async () => {
    const { settleAdoptedContinuationTurnOnFinish } =
      await import("../../../state/continuation-settlement-boot.js");
    const tmpStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-c13-acp-ok-"));
    try {
      const db = openOpenClawAgentDatabase({
        env: { ...process.env, OPENCLAW_STATE_DIR: tmpStateDir },
        agentId: "main",
      }).db as import("node:sqlite").DatabaseSync;
      const now = Date.now();
      db.prepare(
        `INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES ('entry-acp-ok', 'root-acp-ok', 'src-acp-ok', '{}', 'T_ACP_OK', 'T_ACP_OK', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
      ).run(now, now);

      const result = await runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_ACP_OK",
          entryIds: ["entry-acp-ok"],
          rootEntryIds: ["root-acp-ok"],
        },
        () => spawn({}),
      );
      expect(result.status).toBe("accepted");

      const ops = db
        .prepare(
          `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_ACP_OK'`,
        )
        .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
      expect(ops.length).toBeGreaterThanOrEqual(1);
      expect(
        ops.every((o) => o.effect_outcome === "confirmed_succeeded" && o.in_flight_active === 0),
      ).toBe(true);

      const settled = settleAdoptedContinuationTurnOnFinish(db, {
        turnRunId: "T_ACP_OK",
        runTerminal: true,
        now: now + 10,
      });
      expect(settled).toEqual([{ entryId: "entry-acp-ok", nextState: "sent_completed" }]);
    } finally {
      closeOpenClawAgentDatabasesForTest();
      await fs.rm(tmpStateDir, { recursive: true, force: true });
    }
  });
});
