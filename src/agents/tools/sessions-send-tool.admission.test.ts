import { validateAgentParams, formatValidationErrors } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureGatewayDeviceRevocation,
  readGatewayDeviceSourceAuthority,
} from "../../gateway/device-revocation.js";
import { readInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import * as operatorCapture from "../../gateway/operator-run-authority.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { bindSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import { createDiagnosticToolExecutionLiveness } from "../../infra/diagnostic-tool-execution-liveness.js";
import {
  drainSystemEvents,
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  peekSystemEvents,
  SystemEventQueueFullError,
} from "../../infra/system-events.js";
import { createSessionVisibilityChecker } from "../../plugin-sdk/session-visibility.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { stripInterSessionPromptPrefixForDisplay } from "../../sessions/input-provenance.js";
import * as controllerSteer from "../../sessions/session-controller.steer.js";
import { createReplyTurnParticipants } from "../../sessions/session-controller.tool-authority.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import {
  createDurableSessionsSendTestRun,
  setSessionsSendTestActiveRun,
} from "../openclaw-tools.sessions-steering.test-support.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import "../test-helpers/fast-openclaw-tools-sessions.js";
import {
  readFollowupRequest,
  SessionFollowupCompletion,
} from "../subagents/completion/session-followup-completion.js";
import * as subagentRegistry from "../subagents/registry/subagent-registry.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import * as inProcessGateway from "./in-process-gateway.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import * as sessionsSendExecutor from "./sessions-send-executor.js";
import { runSessionsSendA2AFlow } from "./sessions-send-tool.a2a.js";
import * as sessionsSendDelivery from "./sessions-send-tool.delivery.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
import { SessionsSendToolSchema } from "./sessions-send-tool.schema.js";

vi.mock("./sessions-send-tool.a2a.js", () => ({
  runSessionsSendA2AFlow: vi.fn(async () => {}),
}));

const requesterSessionKey = "agent:main:main";
const targetSessionKey = "agent:main:dashboard:admission-target";

const runId = "sessions-send-admission-run";
const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
} satisfies OpenClawConfig;

type GatewayRequest = Parameters<AgentToolGatewayRequestCaller>[0];
function unexpectedRequest(request: GatewayRequest): never {
  throw new Error(`Unexpected Gateway method: ${request.method}`);
}
function mockGateway(
  handle: (request: GatewayRequest) => Promise<unknown> = async (request) =>
    unexpectedRequest(request),
  list = false,
  sessionKey = targetSessionKey,
) {
  return vi.fn().mockImplementation((request: GatewayRequest) => {
    if (request.method === "sessions.resolve") {
      return Promise.resolve({ key: sessionKey, agentId: "main" });
    }
    if (list && request.method === "sessions.list") {
      return Promise.resolve({
        sessions: [{ key: sessionKey, agentId: "main", kind: "direct" }],
      });
    }
    return handle(request);
  });
}
function mockAgentGateway(
  handle: (request: GatewayRequest) => Promise<unknown>,
  list = false,
  sessionKey = targetSessionKey,
) {
  return mockGateway(
    async (request) => (request.method === "agent" ? handle(request) : unexpectedRequest(request)),
    list,
    sessionKey,
  );
}
function operatorFixture(name: string) {
  const context = createContext([], () => config);
  const owner = createOperatorClient({ profileName: `${name}-owner`, scopes: ["operator.write"] });
  const source = captureGatewayDeviceRevocation(
    context,
    { deviceId: `${name}-device`, role: "operator" },
    () => true,
  );
  return { context, owner, source };
}
function createTool(options: Parameters<typeof createSessionsSendTool>[0] = {}) {
  return createSessionsSendTool({
    agentSessionKey: requesterSessionKey,
    config,
    idempotencyKey: runId,
    ...options,
  });
}
function execute(
  tool: ReturnType<typeof createTool>,
  id: string,
  input: Record<string, unknown> = {},
) {
  return tool.execute(id, {
    sessionKey: targetSessionKey,
    message: "Continue the task",
    mode: "followup",
    timeoutSeconds: 0,
    ...input,
  });
}
function putSession(sessionKey: string, entry: Parameters<typeof replaceSessionEntry>[1]) {
  return replaceSessionEntry({ agentId: "main", sessionKey }, entry);
}
function interceptGateway(callGateway: AgentToolGatewayRequestCaller) {
  const gateway = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockImplementation(callGateway);
  const mutation = vi
    .spyOn(sessionsSendDelivery, "callSessionsSendGateway")
    .mockImplementation(callGateway);
  return () => {
    gateway.mockRestore();
    mutation.mockRestore();
  };
}
function requestParams(callGateway: ReturnType<typeof mockGateway>, method: string) {
  return callGateway.mock.calls
    .filter(([request]) => request.method === method)
    .map(([request]) => request.params);
}
function assertPendingAtGate<T>(gate: Promise<void>, pending: Promise<T>, label: string) {
  return awaitGateBeforeSettlement(
    gate,
    pending.then((result) => {
      throw new Error(`${label} settled early: ${JSON.stringify(result)}`);
    }),
    `${label} did not reach its gate`,
  );
}
function inOperatorScope<T>(
  context: ReturnType<typeof createContext>,
  owner: ReturnType<typeof createOperatorClient>,
  source: ReturnType<typeof captureGatewayDeviceRevocation>,
  work: () => Promise<T>,
) {
  return withPluginRuntimeGatewayRequestScope(
    {
      client: owner,
      context,
      isWebchatConnect: () => false,
      hasCurrentClientAuthority: source.isCurrent,
    },
    () =>
      withOperatorToolGatewayAuthority(
        {
          authenticatedUserProfile: owner.authenticatedUserProfile,
          scopes: owner.connect.scopes ?? [],
        },
        work,
      ),
  );
}
async function completeRun(request: GatewayRequest, sessionKey: string, sessionId: string) {
  if (!isRecord(request.params) || typeof request.params.runId !== "string") {
    throw new Error("Expected agent wait run ID");
  }
  await appendTranscriptMessage(
    { agentId: "main", sessionKey, sessionId },
    {
      message: {
        role: "assistant",
        __openclaw: { runId: request.params.runId },
        phase: "final_answer",
        stopReason: "stop",
        content: [{ type: "text", text: "Task complete" }],
      },
    },
  );
  return { status: "ok", terminalReply: { disposition: "visible", text: "Task complete" } };
}

async function trackActualReplyFlow() {
  const { runSessionsSendA2AFlow: runActualFlow } = await vi.importActual<
    typeof import("./sessions-send-tool.a2a.js")
  >("./sessions-send-tool.a2a.js");
  const settled = createDeferredCore();
  vi.mocked(runSessionsSendA2AFlow).mockImplementationOnce((params) =>
    runActualFlow(params).finally(settled.resolve),
  );
  return settled;
}

describe("sessions_send dispatch admission", () => {
  let state: OpenClawTestState;

  beforeEach(async () => {
    state = await createOpenClawTestState({ scenario: "minimal" });
    setRuntimeConfigSnapshot(config);
    setActivePluginRegistry(createSessionConversationTestRegistry());
    resetGatewayWorkAdmission();
    vi.mocked(runSessionsSendA2AFlow).mockReset();
    for (const [sessionKey, sessionId] of [
      [requesterSessionKey, "requester-session"],
      [targetSessionKey, "target-session"],
    ] as const) {
      await putSession(sessionKey, { sessionId, updatedAt: Date.now() });
    }
  });

  afterEach(async () => {
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    resetGatewayWorkAdmission();
    await state.cleanup();
  });

  it.each(["active", "notify"] as const)(
    "uses the caller's bound Gateway for %s peer delivery outside a request",
    async (mode) => {
      const { context, owner, source } = operatorFixture("bound-send");
      const projection = await createSessionRowProjection({
        cfg: config,
        context,
        modelCatalog: [],
      });
      bindSessionRowProjection(context, () => projection);
      const grant = await operatorCapture.prepareGatewayOperatorRunAuthority({
        client: owner,
        context,
        hasCurrentClientAuthority: source.isCurrent,
      });
      const requesterOrigin = captureRequesterOrigin({
        sessionKey: requesterSessionKey,
        operatorProfileId: owner.authenticatedUserProfile?.profileId,
      });
      if (!grant || !requesterOrigin) {
        throw new Error("Missing test caller");
      }
      const { handle, queueMessage } = createDurableSessionsSendTestRun("active-peer");
      const close =
        mode === "active"
          ? await setSessionsSendTestActiveRun(
              "target-session",
              handle,
              targetSessionKey,
              requesterSessionKey,
              config,
            )
          : undefined;
      try {
        const result = await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: requesterSessionKey,
            operatorAuthority: grant.authority,
            requesterOrigin,
            gatewayContextResolver: () => context,
          },
          () =>
            createTool({ callGateway: mockGateway() }).execute("peer-delivery", {
              sessionKey: targetSessionKey,
              message: "Review the updated report",
              timeoutSeconds: 0,
              ...(mode === "notify" ? { mode } : {}),
            }),
        );
        if (mode === "notify") {
          expect(result.details).toMatchObject({ status: "queued", runStarted: false });
          expect(drainSystemEvents(targetSessionKey)).toEqual([
            expect.stringContaining("Review the updated report"),
          ]);
        } else {
          expect(result.details).toMatchObject({
            status: "accepted",
            targetDisposition: "steered",
          });
          expect(queueMessage).toHaveBeenCalledOnce();
        }
      } finally {
        await close?.();
        grant.release();
        source.release();
        projection.dispose();
      }
    },
  );

  it("flattens a 280-character description without reformatting the original peer message", async () => {
    const description = "Verification\r\nis\nready.\u2028🦞\u2029" + "x".repeat(254);
    const message = "  Full original receipt.\n\n" + "🦞".repeat(280) + "  ";
    expect(Value.Check(SessionsSendToolSchema, { message, description })).toBe(true);
    const callGateway = mockAgentGateway(async (request) => {
      expect(
        validateAgentParams(request.params),
        formatValidationErrors(validateAgentParams.errors),
      ).toBe(true);
      if (!isRecord(request.params)) {
        throw new Error("Expected Gateway agent parameters");
      }
      expect(request.params.inputProvenance).toMatchObject({
        kind: "inter_session",
        sourceSessionKey: requesterSessionKey,
        sourceTool: "sessions_send",
        sourceSummary: "Verification is ready. 🦞 " + "x".repeat(254),
      });
      const dispatched = request.params.message;
      expect(typeof dispatched).toBe("string");
      if (typeof dispatched === "string") {
        expect(stripInterSessionPromptPrefixForDisplay(dispatched)).toBe(message);
      }
      return { runId };
    });
    const result = await execute(createTool({ callGateway }), "description-peer", {
      message,
      description,
    });
    expect(result.details, JSON.stringify(result.details)).toMatchObject({ status: "accepted" });
  });

  it("allows the global session to notify itself and send without waiting", async () => {
    const cfg: OpenClawConfig = {
      ...config,
      session: { scope: "global" },
      tools: { sessions: { visibility: "self" } },
    };
    setRuntimeConfigSnapshot(cfg);
    await putSession("global", { sessionId: "global-session", updatedAt: Date.now() });
    const callGateway = mockAgentGateway(async () => ({ runId }));
    const tool = createTool({
      config: cfg,
      agentId: "main",
      agentSessionKey: "global",
      callGateway,
    });
    const notice = await execute(tool, "self-notice", { sessionKey: "global", mode: "notify" });
    expect(notice.details).toMatchObject({ status: "queued", runStarted: false });
    expect(drainSystemEvents("agent:main:global")).toHaveLength(1);
    const sent = await execute(tool, "self-send", { sessionKey: "main" });
    expect(sent.details).toMatchObject({ status: "accepted" });
    expect(requestParams(callGateway, "agent")).toEqual([
      expect.objectContaining({ sessionKey: "global" }),
    ]);
  });

  it("delivers the started turn's answer to a supplied conversation", async () => {
    const callGateway = mockAgentGateway(async (request) => {
      expect(
        validateAgentParams(request.params),
        formatValidationErrors(validateAgentParams.errors),
      ).toBe(true);
      return { runId };
    });
    const replyDestination = { channel: "telegram", to: "group:42", accountId: "ops" };
    const result = await execute(createTool({ callGateway, replyDestination }), "destination");
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(requestParams(callGateway, "agent")).toEqual([
      expect.objectContaining({
        ...replyDestination,
        sessionKey: targetSessionKey,
        deliver: true,
        sourceReplyDeliveryMode: "automatic",
        inputProvenance: expect.objectContaining({
          kind: "inter_session",
          sourceSessionKey: requesterSessionKey,
        }),
      }),
    ]);
  });

  it("delivers a long message without a description in full", async () => {
    const message = "🦞".repeat(300) + "\nend of brief";
    const callGateway = mockAgentGateway(async (request) => {
      if (!isRecord(request.params)) {
        throw new Error("Expected Gateway agent parameters");
      }
      expect(request.params.inputProvenance).toMatchObject({ kind: "inter_session" });
      expect(request.params.inputProvenance).not.toHaveProperty("sourceSummary");
      const dispatched = request.params.message;
      expect(typeof dispatched).toBe("string");
      if (typeof dispatched === "string") {
        expect(stripInterSessionPromptPrefixForDisplay(dispatched)).toBe(message);
      }
      return { runId };
    });
    const result = await execute(createTool({ callGateway }), "long-without-preview", {
      message,
    });
    expect(result.details, JSON.stringify(result.details)).toMatchObject({ status: "accepted" });
    expect(callGateway).toHaveBeenCalled();
  });

  it.each(["x".repeat(281), "x".repeat(279) + "\r\n", " \r\n\u2028", 42])(
    "rejects invalid descriptions before sending: %j",
    async (description) => {
      const callGateway = vi.fn();
      expect(Value.Check(SessionsSendToolSchema, { message: "Original", description })).toBe(false);
      await expect(
        execute(createTool({ callGateway }), "invalid-description", { description }),
      ).rejects.toThrow();
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it.each([
    { configured: undefined, expected: 10_000 },
    { configured: 2_000, expected: 2_000 },
    { configured: 75_000, expected: 75_000 },
  ])("uses a $expected ms Gateway deadline for label lookup and delivery", async (testCase) => {
    const callGateway = mockAgentGateway(async () => ({ runId }));
    const tool = createTool({
      config: { ...config, gateway: { callTimeoutMs: testCase.configured } },
      callGateway,
    });
    const { details } = await tool.execute("send-by-label", {
      label: "synthetic-label",
      message: "Continue the task",
      mode: "followup",
      timeoutSeconds: 0,
    });
    expect(details).toMatchObject({ status: "accepted", runId });
    for (const method of ["sessions.resolve", "agent"]) {
      expect(callGateway).toHaveBeenCalledWith(
        expect.objectContaining({ method, timeoutMs: testCase.expected }),
      );
    }
    expect(requestParams(callGateway, "agent.wait")).toEqual([]);
  });

  it("uses the configured Gateway deadline when ensuring a configured agent main", async () => {
    const main = "agent:worker:main";
    const cfg: OpenClawConfig = {
      ...config,
      agents: { ...config.agents, entries: { ...config.agents.entries, worker: {} } },
      gateway: { callTimeoutMs: 75_000 },
    };
    setRuntimeConfigSnapshot(cfg);
    const callGateway = vi.fn().mockImplementation(async (request: GatewayRequest) => {
      switch (request.method) {
        case "sessions.resolve":
          return {};
        case "sessions.create":
          await replaceSessionEntry(
            { agentId: "worker", sessionKey: main },
            { sessionId: "new-main", updatedAt: Date.now() },
          );
          return {};
        case "agent":
          return { runId };
        default:
          return unexpectedRequest(request);
      }
    });
    const { details } = await execute(
      createTool({
        agentSessionKey: targetSessionKey,
        config: cfg,
        callGateway,
      }),
      "ensure-main",
      { sessionKey: main },
    );
    expect(details).toMatchObject({ status: "accepted" });
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.create", timeoutMs: 75_000 }),
    );
  });

  it.each([
    { target: { sessionKey: targetSessionKey }, configured: undefined, expected: 30_000, wait: 0 },
    { target: { label: "synthetic-label" }, configured: 2_000, expected: 2_000, wait: 60 },
    { target: { label: "synthetic-label" }, configured: 75_000, expected: 75_000, wait: 0 },
    {
      target: { sessionKey: targetSessionKey },
      configured: 2_147_000_000,
      expected: 2_147_000_000,
      wait: 1200,
    },
  ])(
    "returns a schema-valid result at the $expected ms admission deadline (reply wait: $wait s)",
    async ({ target, configured, expected, wait }) => {
      const execution = vi
        .spyOn(sessionsSendExecutor, "executeSessionsSend")
        .mockReturnValue(new Promise(() => {}));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const tool = createTool({ config: { ...config, gateway: { callTimeoutMs: configured } } });
        const pending = tool.execute("admission-deadline", {
          ...target,
          message: "Continue the task",
          timeoutSeconds: wait,
        });
        const settled = vi.fn();
        void pending.then(settled);
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledOnce();
        const { details } = await pending;
        expect(details).toMatchObject({
          runId,
          status: "error",
          error: expect.stringContaining("the message may have been accepted"),
        });
        expect(details).toEqual(
          "sessionKey" in target
            ? expect.objectContaining(target)
            : expect.not.objectContaining({ sessionKey: expect.anything() }),
        );
        expect(Value.Check(tool.outputSchema!, details)).toBe(true);
      } finally {
        vi.useRealTimers();
        execution.mockRestore();
      }
    },
  );

  it("applies peer preferences to new notifications without revoking accepted events", async () => {
    const callGateway = vi.fn();
    callGateway.mockResolvedValue({ key: targetSessionKey, agentId: "main" });
    const tool = createTool({ callGateway });
    const first = await tool.execute("notify-peer", {
      sessionKey: targetSessionKey,
      message: "accepted notice",
      description: "An optional passive preview.",
      mode: "notify",
    });
    expect(first.details).toMatchObject({
      status: "queued",
      durability: "process",
      runStarted: false,
    });
    expect(Value.Check(tool.outputSchema!, first.details)).toBe(true);
    if (!isRecord(first.details)) {
      throw new Error("Expected a notification receipt");
    }
    expect(Value.Check(tool.outputSchema!, { ...first.details, durability: "durable" })).toBe(
      false,
    );
    expect(Value.Check(tool.outputSchema!, { ...first.details, runStarted: true })).toBe(false);
    expect(callGateway.mock.calls.some(([request]) => request.method === "agent")).toBe(false);
    await putSession(targetSessionKey, {
      sessionId: "target-session",
      updatedAt: 2,
      communication: { receive: "never" },
    });
    expect(peekSystemEvents(targetSessionKey)).toHaveLength(1);
    expect(peekSystemEventEntries(targetSessionKey)[0]?.inputProvenance).toMatchObject({
      sourceSummary: "An optional passive preview.",
    });
    const second = await tool.execute("notify-denied", {
      sessionKey: targetSessionKey,
      message: "unaccepted notice",
      mode: "notify",
    });
    expect(second.details).toMatchObject({ status: "forbidden" });
    const consumed = drainSystemEvents(targetSessionKey);
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toContain("accepted notice");
    expect(runSessionsSendA2AFlow).not.toHaveBeenCalled();
  });

  it("delivers a read-only session's notice passively with its origin note", async () => {
    const callGateway = vi.fn().mockResolvedValue({ key: targetSessionKey, agentId: "main" });
    const tool = createTool({
      callGateway,
      sessionPermissionPolicy: { root: "/workspace", mode: "read-only" },
    });
    const { details } = await tool.execute("notify-narrow", {
      sessionKey: targetSessionKey,
      message: "build finished",
      mode: "notify",
    });
    expect(details).toMatchObject({ status: "queued", runStarted: false });
    expect(callGateway.mock.calls.some(([request]) => request.method === "agent")).toBe(false);
    const [event] = drainSystemEvents(targetSessionKey);
    expect(event).toContain(
      `This notice came from session ${requesterSessionKey}, which runs in Read only.`,
    );
    expect(event).not.toContain("tools are limited");
    expect(event).toContain("build finished");
  });

  it("labels a placed-worker sender by its stored mode when no policy is prepared", async () => {
    await putSession(requesterSessionKey, {
      sessionId: "requester-session",
      updatedAt: Date.now(),
      permissionMode: "read-only",
    });
    const tool = createTool({
      callGateway: vi.fn().mockResolvedValue({ key: targetSessionKey, agentId: "main" }),
    });
    await tool.execute("notify-worker", {
      sessionKey: targetSessionKey,
      message: "worker update",
      mode: "notify",
    });
    const [event] = drainSystemEvents(targetSessionKey);
    expect(event).toContain(
      `This notice came from session ${requesterSessionKey}, which runs in Read only.`,
    );
  });

  it("tells the notifying caller when the passive queue is full", async () => {
    const tool = createTool({
      callGateway: vi.fn().mockResolvedValue({ key: targetSessionKey, agentId: "main" }),
    });
    for (let index = 0; index < 20; index += 1) {
      enqueueSystemEventEntry(`pending notice ${index}`, { sessionKey: targetSessionKey });
    }
    const { details } = await tool.execute("notify-full", {
      sessionKey: targetSessionKey,
      message: "late notice",
      mode: "notify",
    });
    expect(details).toMatchObject({
      status: "error",
      error: new SystemEventQueueFullError().message,
    });
    expect(peekSystemEvents(targetSessionKey)).toHaveLength(20);
  });

  it.each([
    { right: "parent", ageMinutes: 0 },
    { right: "parent", ageMinutes: 31 },
    { right: "controller", ageMinutes: 31 },
    { right: "scoped", ageMinutes: 31 },
    { right: "bound-parent", ageMinutes: 31 },
  ] as const)(
    "keeps $right notification rights for a $ageMinutes-minute child",
    async ({ right, ageMinutes }) => {
      const parent = "agent:main:dashboard:notify-parent";
      const child = "agent:main:subagent:notify-child";
      const owner =
        right === "parent" || right === "bound-parent"
          ? parent
          : "agent:main:dashboard:other-parent";
      const sessionId = "notify-child-incarnation";
      const cfg: OpenClawConfig = { ...config, tools: { sessions: { visibility: "tree" } } };
      setRuntimeConfigSnapshot(cfg);
      await putSession(parent, { sessionId: "notify-parent", updatedAt: Date.now() });
      await putSession(child, {
        sessionId,
        updatedAt: Date.now() - ageMinutes * 60_000,
        endedAt: Date.now() - ageMinutes * 60_000,
        status: "done",
        parentSessionKey: owner,
        spawnedBy: owner,
        spawnDepth: 1,
      });
      const callGateway = vi.fn();
      callGateway.mockImplementation(async (request: GatewayRequest) => {
        if (request.method === "sessions.resolve") {
          return { key: child, agentId: "main" };
        }
        if (request.method === "sessions.describe") {
          return {
            session: {
              key: child,
              agentId: "main",
              sessionId,
              parentSessionKey: owner,
              spawnedBy: owner,
              childOwnerSessionKeys: [right === "controller" ? parent : owner],
              ...(right === "controller" ? { controlOwnerSessionKey: parent } : {}),
            },
          };
        }
        return unexpectedRequest(request);
      });
      const tool = createTool({
        config: cfg,
        agentSessionKey: parent,
        callGateway,
        ...(right === "bound-parent" ? { expectedTargetSessionId: sessionId } : {}),
      });
      using _ = {
        [Symbol.dispose]: createSessionVisibilityChecker.registerScopedAccessProvider((request) =>
          right === "scoped" &&
          request.requesterSessionKey === parent &&
          request.targetSessionKey === child
            ? { expectedSessionId: sessionId }
            : undefined,
        ),
      };
      const send = () =>
        tool.execute("notify-lineage", {
          sessionKey: child,
          message: "retained child context",
          mode: "notify",
        });
      const result = await send();
      if (right === "parent") {
        expect(result.details).toMatchObject({
          status: "queued",
          durability: "process",
          runStarted: false,
        });
        expect(drainSystemEvents(child)).toEqual([
          expect.stringContaining("retained child context"),
        ]);
      } else {
        expect(result.details).toMatchObject({
          status: "forbidden",
          error: expect.stringContaining(
            "Notifications cannot outlive an exact-session access grant",
          ),
        });
        expect(peekSystemEvents(child)).toEqual([]);
      }
      expect(callGateway.mock.calls.some(([request]) => request.method === "agent")).toBe(false);
    },
  );

  it.each(["send", "receive"] as const)(
    "rechecks an in-place default %s policy publication at final input admission",
    async (direction) => {
      const currentConfig: OpenClawConfig = {
        ...config,
        session: { ...config.session, communication: { send: "always", receive: "always" } },
      };
      setRuntimeConfigSnapshot(currentConfig);
      let admitted = false;
      const callGateway = mockAgentGateway(async (request) => {
        currentConfig.session!.communication![direction] = "never";
        setRuntimeConfigSnapshot(currentConfig);
        request.assertDispatchCurrent?.();
        request.sessionMutationCommitGuard?.();
        admitted = true;
        return { runId, status: "accepted" };
      });
      const result = await execute(
        createTool({ config: currentConfig, callGateway }),
        "revoked-default",
      );
      expect(admitted).toBe(false);
      expect(result.details).toMatchObject({
        status: "error",
        error: expect.stringContaining("communication"),
      });
      expect(runSessionsSendA2AFlow).not.toHaveBeenCalled();
    },
  );

  it.each([
    { timeoutSeconds: 1, configured: 45_000, admissionDelay: 31_000 },
    { timeoutSeconds: 1200, configured: undefined, admissionDelay: 2_000 },
  ])(
    "preserves a $timeoutSeconds-second reply wait after $admissionDelay ms of admission",
    async ({ timeoutSeconds, configured, admissionDelay }) => {
      await putSession(targetSessionKey, {
        sessionId: "target-session",
        updatedAt: 1,
        spawnedBy: requesterSessionKey,
      });
      const { context, owner, source } = operatorFixture("send");
      const finish = createDeferredCore();
      const admitted = createDeferredCore();
      const liveness = createDiagnosticToolExecutionLiveness();
      let result: unknown;
      let completion: SessionFollowupCompletion | undefined;
      const capturing = createDeferredCore();
      const allowCapture = createDeferredCore();
      let invocationStarted = false;
      const capture = operatorCapture.prepareGatewayOperatorRunAuthority;
      const heldCapture = vi
        .spyOn(operatorCapture, "prepareGatewayOperatorRunAuthority")
        .mockImplementation(async (...args) => {
          const captured = await capture(...args);
          if (invocationStarted) {
            capturing.resolve();
            await allowCapture.promise;
          }
          return captured;
        });
      vi.mocked(runSessionsSendA2AFlow).mockImplementationOnce(() => finish.promise);
      const callGateway = mockAgentGateway(async () => {
        const followup = readFollowupRequest(runId, targetSessionKey);
        if (!followup) {
          throw new Error("Expected retained child result custody");
        }
        completion = SessionFollowupCompletion.bind(followup);
        followup.completion = completion;
        completion.markAccepted(runId);
        admitted.resolve();
        return { runId, status: "accepted" };
      }, true);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const deadline = Date.now() + (configured ?? 30_000) + timeoutSeconds * 1000;
      const pending = liveness
        .run(() =>
          inOperatorScope(context, owner, source, async () => {
            const participants = createReplyTurnParticipants({
              operatorAuthority:
                getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority,
            });
            try {
              return await withGatewayToolCallerIdentity(
                {
                  agentId: "main",
                  sessionKey: requesterSessionKey,
                  personalToolParticipants: participants,
                  gatewayContextResolver: () => context,
                  receiptAuthority: () => true,
                },
                () => {
                  invocationStarted = true;
                  return execute(
                    createTool({
                      config: { ...config, gateway: { callTimeoutMs: configured } },
                      callGateway,
                    }),
                    "send-followup",
                    { timeoutSeconds },
                  );
                },
              );
            } finally {
              participants.close();
            }
          }),
        )
        .then((value) => {
          result = value.details;
          return value;
        });
      try {
        await assertPendingAtGate(capturing.promise, pending, "Reply-source capture");
        expect.soft(liveness.view.deadlineAtMs).toBe(deadline);
        await vi.advanceTimersByTimeAsync(admissionDelay);
        expect(runSessionsSendA2AFlow).not.toHaveBeenCalled();
        allowCapture.resolve();
        await assertPendingAtGate(admitted.promise, pending, "Child admission");
        if (timeoutSeconds > 1) {
          await vi.advanceTimersByTimeAsync(900_001);
          expect(result).toBeUndefined();
          await vi.advanceTimersByTimeAsync(299_999);
          expect.soft(result).toMatchObject({ status: "accepted", runId });
        }
        await completion!.settle(runId, {
          status: "ok",
          replyText: "Task complete",
          terminalReply: { disposition: "visible", text: "Task complete" },
        });
        completion!.finishExecution(runId);
        await vi.advanceTimersByTimeAsync(0);
        if (timeoutSeconds === 1) {
          expect((await pending).details).toMatchObject({ status: "ok", reply: "Task complete" });
          expect(runSessionsSendA2AFlow).not.toHaveBeenCalled();
        } else {
          expect(runSessionsSendA2AFlow).toHaveBeenCalledWith(
            expect.objectContaining({
              reply: expect.objectContaining({ replyText: "Task complete" }),
            }),
          );
          source.release();
          expect(readGatewayDeviceSourceAuthority(source.isCurrent)?.()).toBe(true);
        }
      } finally {
        vi.useRealTimers();
        allowCapture.resolve();
        finish.resolve();
        completion?.close();
        await pending;
        liveness.close();
        heldCapture.mockRestore();
        source.release();
      }
    },
  );

  it.each([undefined, false])(
    "reports no queued follow-up without permission to send to a thread (%s)",
    async (allowThreadTargets) => {
      const sessionKey = "agent:main:main:thread:42001:42";
      await putSession(sessionKey, { sessionId: "self-session", updatedAt: 1 });
      const callGateway = vi.fn().mockImplementation(async (request: GatewayRequest) => {
        if (request.method === "sessions.resolve") {
          return { key: sessionKey, agentId: "main" };
        }
        return unexpectedRequest(request);
      });
      const tool = createTool({
        config: {
          ...config,
          tools: { ...config.tools, sessions: { ...config.tools.sessions, allowThreadTargets } },
        },
        agentSessionKey: sessionKey,
        agentSessionId: "self-session",
        requesterOrigin: { channel: "telegram", to: "original-recipient", threadId: 42 },
        callGateway,
      });
      const result = await execute(tool, "refused", { sessionKey, mode: "followup" });
      expect(result.details).toMatchObject({
        status: "error",
        error: expect.stringContaining("Nothing was queued"),
      });
      expect(result.details).not.toHaveProperty("targetDisposition");
      expect(requestParams(callGateway, "agent")).toEqual([]);
    },
  );

  it.each([
    {
      sourceKey: "agent:main:direct:identity-linked-person",
      mode: "followup",
      threadId: undefined,
    },
    { sourceKey: "agent:main:main:thread:42001:42", mode: "followup", threadId: 42 },
    { sourceKey: "agent:main:telegram:group:-100123:topic:42", mode: undefined, threadId: 42 },
  ])(
    "keeps the admitted route for a self-send to $sourceKey",
    async ({ sourceKey, mode, threadId }) => {
      const sourceId = "self-session";
      const currentConfig =
        threadId === undefined
          ? config
          : {
              ...config,
              tools: {
                ...config.tools,
                sessions: { ...config.tools.sessions, allowThreadTargets: true },
              },
            };
      setRuntimeConfigSnapshot(currentConfig);
      const originalRoute = {
        channel: "telegram",
        accountId: "default",
        to: "original-recipient",
        ...(threadId ? { threadId: String(threadId) } : {}),
      };
      const laterRoute = {
        channel: "telegram",
        accountId: "other",
        to: "later-recipient",
        threadId: "43",
      };
      const entry = { sessionId: sourceId, updatedAt: 1, lifecycleRevision: "original-generation" };
      const settled = await trackActualReplyFlow();
      await putSession(sourceKey, {
        ...entry,
        delivery: normalizeSessionDeliveryState({ context: originalRoute }),
      });
      const callGateway = vi.fn().mockImplementation(async (request: GatewayRequest) => {
        switch (request.method) {
          case "sessions.resolve":
            return { key: sourceKey, agentId: "main" };
          case "sessions.list":
            return { sessions: [{ key: sourceKey, agentId: "main", deliveryContext: laterRoute }] };
          case "agent.wait":
            return completeRun(request, sourceKey, sourceId);
          case "agent":
            await putSession(sourceKey, {
              ...entry,
              updatedAt: 2,
              delivery: normalizeSessionDeliveryState({ context: laterRoute }),
            });
            return { runId };
          case "send":
            return { messageId: "final-reply" };
        }
        return unexpectedRequest(request);
      });
      const restoreGateway = interceptGateway(callGateway);
      try {
        const tool = createOpenClawTools({
          agentSessionKey: sourceKey,
          sessionId: sourceId,
          agentChannel: originalRoute.channel,
          agentAccountId: originalRoute.accountId,
          agentThreadId: threadId,
          currentMessagingTarget: originalRoute.to,
          config: { ...currentConfig, gateway: { callTimeoutMs: 65_000 } },
          disableMessageTool: true,
          disablePluginTools: true,
          wrapBeforeToolCallHook: false,
        }).find((candidate) => candidate.name === "sessions_send");
        expect(tool).toBeDefined();
        const result = await execute(tool!, "self-followup", { sessionKey: sourceKey, mode });
        expect(result.details).toMatchObject({
          status: "accepted",
          targetDisposition: "queued",
          delivery: { status: "pending" },
        });
        await settled.promise;
        expect.soft(requestParams(callGateway, "agent")).toEqual([
          expect.objectContaining({
            ...originalRoute,
            sessionKey: sourceKey,
            deliver: false,
            sourceReplyDeliveryMode: "message_tool_only",
            inputProvenance: expect.objectContaining({
              kind: "inter_session",
              sourceSessionKey: sourceKey,
            }),
          }),
        ]);
        expect
          .soft(requestParams(callGateway, "send"))
          .toEqual([expect.objectContaining({ ...originalRoute, message: "Task complete" })]);
        expect(callGateway).toHaveBeenCalledWith(
          expect.objectContaining({ method: "send", timeoutMs: 65_000 }),
        );
        const [sendParams] = requestParams(callGateway, "send");
        expect(readInProcessSessionDeliveryGeneration(sendParams)).toEqual({
          agentId: "main",
          storePath: expect.any(String),
          sessionKey: sourceKey,
        });
        expect(sendParams).toHaveProperty("idempotencyKey", `sessions-send:${runId}`);
        expect(sendParams).not.toHaveProperty("sessionGeneration");
      } finally {
        restoreGateway();
      }
    },
  );

  it("preserves the accepted receipt when the caller is revoked during dispatch", async () => {
    const controller = new AbortController();
    const callGateway = mockAgentGateway(async () => {
      controller.abort(new Error("Caller revoked after acceptance"));
      return { runId, status: "accepted" };
    }, true);
    const result = await execute(
      createTool({ callGateway, signal: controller.signal }),
      "accepted-before-revocation",
    );
    expect(result.details).toMatchObject({
      runId,
      status: "accepted",
      sessionKey: targetSessionKey,
    });
    expect(requestParams(callGateway, "agent")).toHaveLength(1);
    expect(requestParams(callGateway, "agent.wait")).toHaveLength(0);
  });

  it.each(["rejected", "revoked", "pending"] as const)(
    "does not start A2A when admission is %s",
    async (admission) => {
      const controller = new AbortController();
      const rejection = "Task admission failed before dispatch";
      const callGateway = mockGateway(async (request) => {
        switch (request.method) {
          case "agent":
            if (admission !== "pending") {
              if (admission === "revoked") {
                controller.abort(new Error(rejection));
              }
              throw new Error(rejection);
            }
            return { runId, status: "in_flight", admissionPending: true };
          case "agent.wait":
            return { status: "timeout" };
          default:
            return unexpectedRequest(request);
        }
      }, true);
      const result = await execute(
        createTool({ callGateway, signal: controller.signal }),
        "send-followup",
      );
      expect.soft(result.details).toMatchObject({
        status: "error",
        runId,
        sessionKey: targetSessionKey,
        error:
          admission !== "pending"
            ? rejection
            : expect.stringMatching(/admission|unconfirmed|pending/i),
      });
      if (admission === "pending") {
        expect.soft(result.details).toMatchObject({
          sentBeforeError: true,
          error: expect.stringMatching(/(?:inspect|check).*before.*retry/i),
        });
      } else {
        expect.soft(result.details).not.toHaveProperty("sentBeforeError");
      }
      expect.soft(runSessionsSendA2AFlow).not.toHaveBeenCalled();
      expect.soft(requestParams(callGateway, "agent")).toHaveLength(1);
      expect.soft(requestParams(callGateway, "agent.wait")).toHaveLength(0);
    },
  );

  async function runOperatorChildSend(params: {
    name: string;
    childSessionKey: string;
    sessionId?: string;
    createdIndependently: boolean;
    input: Record<string, unknown>;
    setup?: () => Promise<() => Promise<void>>;
  }) {
    await putSession(params.childSessionKey, {
      sessionId: params.sessionId ?? "target-session",
      updatedAt: 1,
      spawnedBy: requesterSessionKey,
      spawnDepth: 1,
      ...(params.createdIndependently ? { createdIndependently: true } : {}),
    });
    const { context, owner, source } = operatorFixture(params.name);
    const requesterOrigin = captureRequesterOrigin({
      sessionKey: requesterSessionKey,
      operatorProfileId: owner.authenticatedUserProfile?.profileId,
    });
    if (!requesterOrigin) {
      throw new Error("Missing test requester origin");
    }
    const callGateway = mockAgentGateway(
      async () => ({ runId, status: "accepted" }),
      true,
      params.childSessionKey,
    );
    const registerSpy = vi
      .spyOn(subagentRegistry, "registerSubagentRun")
      .mockResolvedValue(undefined);
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = await params.setup?.();
      const result = await inOperatorScope(context, owner, source, async () => {
        const participants = createReplyTurnParticipants({
          operatorAuthority:
            getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority,
        });
        try {
          return await withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: requesterSessionKey,
              personalToolParticipants: participants,
              requesterOrigin,
              gatewayContextResolver: () => context,
              receiptAuthority: () => true,
            },
            () =>
              execute(
                createTool({
                  agentSessionKey: requesterSessionKey,
                  requesterTurnRunId: "requester-turn",
                  callGateway,
                }),
                params.name,
                { sessionKey: params.childSessionKey, ...params.input },
              ),
          );
        } finally {
          participants.close();
        }
      });
      return { result, callGateway, registerCalls: [...registerSpy.mock.calls] };
    } finally {
      source.release();
      registerSpy.mockRestore();
      await cleanup?.();
    }
  }

  it.each([true, false])(
    "limits async followup subagent settlement to supervised children (createdIndependently=%s)",
    async (createdIndependently) => {
      // Seed a fresh key per case because replaceSessionEntry preserves existing provenance.
      const childSessionKey = createdIndependently
        ? "agent:main:dashboard:independent-followup-target"
        : "agent:main:dashboard:supervised-followup-target";
      const { result, registerCalls } = await runOperatorChildSend({
        name: `settlement-${createdIndependently}`,
        childSessionKey,
        createdIndependently,
        input: { mode: "followup", timeoutSeconds: 0 },
      });
      expect(result.details, JSON.stringify(result.details)).toMatchObject({
        runId,
        status: "accepted",
        sessionKey: childSessionKey,
        delivery: { status: createdIndependently ? "skipped" : "pending" },
      });
      if (createdIndependently) {
        expect(registerCalls).toEqual([]);
      } else {
        expect(registerCalls).toEqual([
          [
            expect.objectContaining({
              runId,
              childSessionKey,
              requesterSessionKey,
              completionTarget: "parent",
              expectsCompletionMessage: true,
            }),
            expect.anything(),
          ],
        ]);
      }
    },
  );

  it("preserves the separate-turn fallback for waited steers to busy independent sessions", async () => {
    const childSessionKey = "agent:main:dashboard:independent-steer-target";
    const childSessionId = "independent-steer-session";
    const steerSpy = vi
      .spyOn(controllerSteer, "steerSessionControllerOperation")
      .mockResolvedValueOnce({ status: "rejected", reason: "injection_unavailable" });
    try {
      const { result, callGateway, registerCalls } = await runOperatorChildSend({
        name: "independent-steer-fallback",
        childSessionKey,
        sessionId: childSessionId,
        createdIndependently: true,
        input: { mode: "steer", timeoutSeconds: 30 },
        setup: () =>
          setSessionsSendTestActiveRun(
            childSessionId,
            createDurableSessionsSendTestRun("active-independent-run").handle,
            childSessionKey,
            requesterSessionKey,
            config,
          ),
      });
      expect(steerSpy).toHaveBeenCalledOnce();
      expect(requestParams(callGateway, "agent")).toHaveLength(1);
      expect(result.details).toMatchObject({
        runId,
        status: "accepted",
        sessionKey: childSessionKey,
        targetDisposition: "queued",
        delivery: { status: "skipped" },
      });
      expect(registerCalls).toEqual([]);
    } finally {
      steerSpy.mockRestore();
    }
  });
});
