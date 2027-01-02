import path from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  listSessionParticipantsReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import {
  assertOwnedTranscriptWriteCommit,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";

const { config, callGatewayMock } = vi.hoisted(() => ({
  config: {
    session: { mainKey: "main", scope: "per-sender" },
    tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
  } satisfies OpenClawConfig,
  callGatewayMock: vi.fn(),
}));
// mock-isolation: Steering stays in this receiver; unexpected RPCs must hit the spy, never a live Gateway.
vi.mock("../gateway/call.js", () => ({ callGateway: (opts: unknown) => callGatewayMock(opts) }));
// mock-isolation: Pin this routing fixture; live config publication is covered by Gateway admission tests.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => config,
  resolveGatewayPort: () => 18789,
}));

import "./test-helpers/fast-openclaw-tools-sessions.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { waitForSessionParticipantRecording } from "../sessions/session-participant-recording.js";
import { useAgentDatabaseDirectories } from "../state/openclaw-agent-db-lifecycle.test-support.js";
import { createSessionConversationTestRegistry } from "../test-utils/session-conversation-registry.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { createSteeredCliMessageInjection } from "./cli-runner/execute-plugin.steered-transcript.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "./embedded-agent-runner/run/attempt-queue-message.js";
import type { EmbeddedAgentQueueMessageOptions } from "./embedded-agent-runner/runs.js";
import {
  createEmbeddedRunHandle,
  testing as embeddedRunsTesting,
} from "./embedded-agent-runner/runs.test-support.js";
import {
  activeRun,
  createSessionsSendTestCaller,
  setSessionsSendTestActiveRun,
} from "./openclaw-tools.sessions-steering.test-support.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "./sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { trySessionsSendActiveRunDelivery } from "./tools/sessions-send-tool.delivery.js";
import { createSessionsSendTool } from "./tools/sessions-send-tool.js";

const tempDirs = useAgentDatabaseDirectories();

const requesterKey = "agent:re-portal:main";
function sendTool(testConfig: OpenClawConfig, callerKey = requesterKey) {
  return createSessionsSendTool({
    agentSessionKey: callerKey,
    agentChannel: "telegram",
    callGateway: callGatewayMock,
    config: testConfig,
  });
}
function userEntries(scope: Parameters<typeof SessionManager.open>[0], dir: string) {
  return SessionManager.open(scope, dir)
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
    );
}
async function steeringFixture(sessionKey: string, alternateStore = false, updatedAt = Date.now()) {
  const dir = tempDirs.make("openclaw-steering-");
  const store = alternateStore
    ? path.join(dir, "agents", "{agentId}", "sessions", "sessions.json")
    : path.join(dir, "sessions.json");
  const scope = {
    agentId: "leasing-ops",
    sessionId: "caller-active-session",
    sessionKey,
    storePath: alternateStore
      ? resolveSessionStorePathCore(undefined, { agentId: "leasing-ops" })
      : store,
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt });
  return { dir, scope, testConfig: { ...config, session: { ...config.session, store } } };
}
registerAgentSessionLoopTestLifecycle();
beforeEach(() => {
  resetGatewayWorkAdmission();
  callGatewayMock.mockReset();
  embeddedRunsTesting.resetActiveEmbeddedRuns();
  setActivePluginRegistry(createSessionConversationTestRegistry());
});
afterEach(() => {
  resetGatewayWorkAdmission();
  embeddedRunsTesting.resetActiveEmbeddedRuns();
});

it.each(["current", "revoked"] as const)(
  "checks a %s parent writer independently of active child steering",
  async (writer) => {
    const childKey = "agent:leasing-ops:subagent:steering-child";
    const { dir, scope, testConfig } = await steeringFixture(childKey);
    const parent = {
      agentId: scope.agentId,
      sessionKey: "agent:leasing-ops:main",
      sessionId: "parent-session",
      storePath: scope.storePath,
    };
    await upsertSessionEntryCore(parent, { sessionId: parent.sessionId, updatedAt: 1 });
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: Date.now(),
      spawnedBy: parent.sessionKey,
    });
    const queued = await activeRun(childKey, {
      config: testConfig,
      requesterSessionKey: parent.sessionKey,
    });
    const tool = sendTool(testConfig, parent.sessionKey);
    const assertParent = vi.fn(() => {
      if (writer === "revoked") {
        throw new Error("parent writer revoked");
      }
    });
    await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: parent,
        assertCommitAllowed: assertParent,
        withTranscriptWrite: async (write) => await write(),
      },
      async () => {
        const result = await withGatewayToolCallerIdentity(
          createSessionsSendTestCaller(parent.sessionKey),
          () =>
            tool.execute("steer-child", {
              mode: "steer",
              sessionKey: childKey,
              message: "check the latest revision",
              timeoutSeconds: 0,
            }),
        );
        expect(assertParent).toHaveBeenCalled();
        if (writer === "revoked") {
          expect(result.details).toMatchObject({ status: "error", error: "parent writer revoked" });
          return;
        }
        expect(result.details).toMatchObject({ status: "accepted", targetDisposition: "steered" });
        assertOwnedTranscriptWriteCommit(parent);
        expect(() => assertOwnedTranscriptWriteCommit(scope)).toThrow(
          "session writer claim changed",
        );
      },
    );
    if (writer === "revoked") {
      expect(queued).not.toHaveBeenCalled();
      expect(userEntries(scope, dir)).toHaveLength(0);
    } else {
      expect(queued).toHaveBeenCalledOnce();
      expect(userEntries(scope, dir)).toMatchObject([
        { content: expect.stringContaining("check the latest revision") },
      ]);
    }
    expect(userEntries(parent, dir)).toHaveLength(0);
    expect(callGatewayMock.mock.calls.some(([req]) => req.method === "agent")).toBe(false);
  },
);

it("saves a correction sent as the owner under the busy worker's writer", async () => {
  const workerKey = "agent:leasing-ops:dashboard:worker";
  const { dir, scope, testConfig } = await steeringFixture(workerKey);
  const sender = { ...scope, sessionKey: "agent:leasing-ops:main", sessionId: "sender-session" };
  await activeRun(workerKey, { config: testConfig, requesterSessionKey: sender.sessionKey });
  const message = "use the South warehouse";
  const result = await withOwnedSessionTranscriptWrites(
    {
      sessionTarget: sender,
      assertCommitAllowed: () => {},
      withTranscriptWrite: async (write) => await write(),
    },
    () =>
      withGatewayToolCallerIdentity(createSessionsSendTestCaller(sender.sessionKey), () =>
        trySessionsSendActiveRunDelivery(
          {
            cfg: testConfig,
            callGateway: callGatewayMock,
            runId: "owner-correction",
            mode: "steer",
            sendParams: {
              message,
              agentId: scope.agentId,
              inputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
              sourceReplyDeliveryMode: "automatic",
            },
            sessionKey: workerKey,
            sessionStoreTarget: { ...scope, canonicalKey: workerKey },
          },
          false,
        ),
      ),
  );
  expect(result).toEqual({
    ok: true,
    runId: "owner-correction",
    targetDisposition: "steered",
    steeredRunId: expect.any(String),
  });
  expect(userEntries(scope, dir)).toMatchObject([{ content: message }]);
});

it("tells the sender when a busy CLI worker has not read its correction yet and keeps the sender's mode", async () => {
  const workerKey = "agent:leasing-ops:dashboard:worker";
  const { dir, scope, testConfig } = await steeringFixture(workerKey);
  await upsertSessionEntryCore(scope, { permissionMode: "guarded" });
  const written = createDeferred();
  const read = createDeferred();
  await setSessionsSendTestActiveRun(
    scope.sessionId,
    {
      ...createEmbeddedRunHandle(),
      messageInjectionV2: createSteeredCliMessageInjection({
        getInjection: () => ({
          isAvailable: () => true,
          queueMessage: async (_text, withCurrent, options) => {
            await withCurrent(() => {});
            options?.onInputWritten?.();
            written.resolve();
            await read.promise;
          },
        }),
        signal: new AbortController().signal,
        context: {
          params: { runId: "busy-worker", cwd: dir, workspaceDir: dir },
          backendResolved: { id: "claude-cli" },
        },
      }),
    },
    workerKey,
    requesterKey,
    testConfig,
    scope.storePath,
  );
  const tool = createSessionsSendTool({
    agentSessionKey: requesterKey,
    agentChannel: "telegram",
    callGateway: callGatewayMock,
    config: testConfig,
    sessionPermissionPolicy: { root: dir, mode: "guarded" },
  });
  const operator = { profileId: "sender-profile", scopes: ["operator.write" as const] };
  const caller = {
    ...createSessionsSendTestCaller(requesterKey),
    operatorAuthority: createTestOperatorAuthority({ ...operator, recoverySnapshot: operator }),
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const send = withGatewayToolCallerIdentity(caller, () =>
      tool.execute("unread-correction", {
        mode: "steer",
        sessionKey: workerKey,
        message: "use the South warehouse",
        timeoutSeconds: 0,
      }),
    );
    await Promise.race([written.promise, send]);
    await vi.advanceTimersByTimeAsync(30_000);
    const { details } = await send;
    expect(details).toMatchObject({
      status: "accepted",
      targetDisposition: "steered",
      sessionKey: workerKey,
      note: expect.stringContaining("not read yet"),
    });
    expect(Value.Check(tool.outputSchema!, details)).toBe(true);
    expect(userEntries(scope, dir)).toHaveLength(0);
    const { rows } = await readSessionQueuedInputPage(scope);
    expect(rows.map((row) => JSON.parse(row.origin_source_json ?? "{}"))).toEqual([
      expect.objectContaining({ permissionCeiling: "guarded" }),
    ]);
  } finally {
    vi.useRealTimers();
    read.resolve();
  }
  await vi.waitFor(() => expect(userEntries(scope, dir)).toHaveLength(1));
  expect(callGatewayMock.mock.calls.some(([request]) => request.method === "agent")).toBe(false);
});

it.each(["idle target", "missing", "different", "different account", "attach session"] as const)(
  "explicit sessions_send steering never refuses %s requester identity",
  async (identity) => {
    const targetKey = "agent:leasing-ops:dashboard:active-target";
    const {
      scope: { storePath },
      testConfig,
    } = await steeringFixture(targetKey, false, 1);
    await upsertSessionEntryCore(
      { agentId: "re-portal", sessionKey: requesterKey, storePath },
      { sessionId: "requester-session", updatedAt: 1 },
    );
    const queue =
      identity === "idle target"
        ? undefined
        : await activeRun(targetKey, {
            config: testConfig,
            requesterSessionKey: requesterKey,
          });
    callGatewayMock.mockImplementation(async ({ method }: { method?: string }) =>
      method === "agent" ? { runId: "fallback-run", status: "accepted", acceptedAt: 1 } : undefined,
    );
    const caller = createSessionsSendTestCaller(requesterKey);
    const tool =
      identity === "attach session"
        ? createSessionsSendTool({
            agentSessionKey: requesterKey,
            callGateway: callGatewayMock,
            config: testConfig,
            currentConversationOrigin: "server-session",
          })
        : sendTool(testConfig);
    const result = await withGatewayToolCallerIdentity(
      identity === "missing"
        ? undefined
        : identity === "attach session"
          ? { agentId: caller.agentId, sessionKey: caller.sessionKey }
          : identity === "idle target"
            ? caller
            : {
                ...caller,
                requesterOrigin: {
                  ...caller.requesterOrigin,
                  ...(identity === "different"
                    ? { senderId: "bob" }
                    : { accountId: "other-account" }),
                },
              },
      () =>
        tool.execute("fallback-steer", {
          mode: "steer",
          sessionKey: targetKey,
          message: "stop the current work",
          timeoutSeconds: 0,
        }),
    );
    const joins = identity !== "idle target" && identity !== "missing";
    expect(result.details).toMatchObject({
      status: "accepted",
      targetDisposition: joins ? "steered" : "queued",
    });
    const admissions = callGatewayMock.mock.calls.filter(([request]) => request.method === "agent");
    expect(admissions).toHaveLength(joins ? 0 : 1);
    if (!joins) {
      expect(admissions[0]?.[0].params).toMatchObject({ sessionKey: targetKey });
    }
    if (identity === "missing") {
      expect(queue).not.toHaveBeenCalled();
    }
  },
);

it.each([
  [undefined, false, false, false, false, false],
  ["steer", true, false, true, false, false],
  ["steer", false, true, false, false, false],
  [undefined, false, false, false, true, false],
  [undefined, false, false, false, true, true],
  [undefined, false, false, false, false, true],
] as const)(
  "persists steering provenance: mode=%s alternateStore=%s hiddenRun=%s refreshedDisplay=%s ownChild=%s defaultTimeout=%s",
  async (mode, alternateStore, hiddenRun, refreshedDisplay, ownChild, defaultTimeout) => {
    const runId = "hidden-sessions-send-steering-run";
    const sessionKey = ownChild
      ? "agent:leasing-ops:subagent:active-child"
      : mode === "steer" || defaultTimeout
        ? "agent:leasing-ops:dashboard:active-target"
        : "agent:leasing-ops:cron:monthly-utility:run:run-fast";
    const callerKey = ownChild ? "agent:leasing-ops:main" : requesterKey;
    const { dir, scope, testConfig } = await steeringFixture(sessionKey, alternateStore);
    if (ownChild) {
      await upsertSessionEntryCore(
        { ...scope, sessionKey: callerKey },
        { sessionId: "parent-session", updatedAt: Date.now() },
      );
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: Date.now(),
        spawnedBy: callerKey,
        spawnDepth: 1,
      });
    }
    const sessionManager = SessionManager.open(scope, dir);
    guardSessionManager(sessionManager);
    const { session } = await createTestSession({ sessionManager });
    const held = holdAssistantResponse("ready");
    let responding = false;
    let closing = false;
    const initialResponseStarted = createDeferred();
    streamMocks.streamSimple.mockImplementation((model) => {
      if (responding || closing) {
        return createAssistantResultStream(createAssistant(model, "received"));
      }
      responding = true;
      initialResponseStarted.resolve();
      return held.response;
    });
    const prompt = session.prompt("wait for another session");
    const pending: Promise<unknown>[] = [prompt];
    try {
      await Promise.race([initialResponseStarted.promise, prompt]);
      expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
      const queueMessage = vi.fn(
        (text: string, options?: EmbeddedAgentQueueMessageOptions, assertCurrent?: () => void) =>
          steerActiveSessionWithOptionalDeliveryWait(session, text, options, sessionKey, () => {
            assertCurrent?.();
            return true;
          }),
      );
      await setSessionsSendTestActiveRun(
        "caller-active-session",
        {
          ...(hiddenRun ? { runId } : {}),
          queueMessage,
          messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
          isStreaming: () => true,
          isCompacting: () => false,
          supportsTranscriptCommitWait: true,
          sourceReplyDeliveryMode: mode === "steer" ? "automatic" : "message_tool_only",
          abort: () => {},
        },
        sessionKey,
        callerKey,
        testConfig,
        scope.storePath,
      );
      if (hiddenRun) {
        registerAgentRunContext(runId, {
          isControlUiVisible: false,
          projectSessionMessages: false,
        });
      }
      callGatewayMock.mockImplementation(async ({ method }: { method?: string }) => {
        if (method === "agent") {
          throw new Error("fallback agent should not start");
        }
        return {};
      });

      const tool = sendTool(testConfig, callerKey);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const caller = createSessionsSendTestCaller(callerKey);
      if (refreshedDisplay) {
        caller.requesterOrigin = {
          ...caller.requesterOrigin,
          senderName: "Updated requester name",
          senderUsername: "updated-requester",
        };
      }
      const send = withGatewayToolCallerIdentity(caller, () =>
        tool.execute("call-run-scoped-caller", {
          mode,
          sessionKey,
          message: "[TASK-COMPLETE] re-portal occupancy ready",
          ...(defaultTimeout ? {} : { timeoutSeconds: 0 }),
        }),
      );
      pending.push(send);
      const result = await send;
      expect(session.pendingMessageCount).toBe(1);
      expect(userEntries(scope, dir)).toHaveLength(1);
      vi.useRealTimers();
      held.release();
      await prompt;

      expect(result.details).toMatchObject({
        status: "accepted",
        targetDisposition: "steered",
        sessionKey,
        delivery: { status: "skipped" },
      });
      expect(queueMessage).toHaveBeenCalledOnce();
      expect(queueMessage.mock.calls[0]?.[1]?.waitForTranscriptCommit).toBe(false);
      expect(queueMessage.mock.calls[0]?.[1]?.deliveryTimeoutMs).toBeUndefined();
      expect(queueMessage.mock.calls[0]?.[1]).not.toHaveProperty("sourceReplyDeliveryMode");
      expect(queueMessage.mock.calls[0]?.[1]?.isInboundUserMessage).toBeUndefined();
      const entries = userEntries(scope, dir);
      expect(entries).toHaveLength(2);
      expect(session.pendingMessageCount).toBe(0);
      expect(entries).toContainEqual(
        expect.objectContaining({
          provenance: {
            kind: "inter_session",
            sourceSessionKey: callerKey,
            sourceChannel: "telegram",
            sourceTool: "sessions_send",
          },
        }),
      );
      expect(callGatewayMock.mock.calls.some(([request]) => request.method === "agent")).toBe(
        false,
      );
      await waitForSessionParticipantRecording(scope);
      const participants = listSessionParticipantsReadOnly(scope).get(sessionKey);
      if (ownChild) {
        expect(participants).toBeUndefined();
      } else {
        expect(participants).toEqual([
          expect.objectContaining({
            identity: { type: "agent", id: "re-portal" },
            contributionCount: 1,
          }),
        ]);
      }
    } finally {
      vi.useRealTimers();
      closing = true;
      held.release();
      await session.abort();
      await Promise.allSettled(pending);
      clearAgentRunContext(runId);
    }
  },
);

it.each([
  { sender: "guarded", target: "guarded", sent: "guarded" },
  { sender: "guarded", target: "read-only", sent: "guarded" },
  { sender: "full", target: "guarded", sent: undefined },
] as const)(
  "sends a $sender sender's mode along to a $target target that isn't broader",
  async ({ sender, target, sent }) => {
    const targetKey = "agent:leasing-ops:dashboard:waiting-target";
    const {
      scope: { storePath },
      testConfig,
    } = await steeringFixture(targetKey, false, 1);
    await upsertSessionEntryCore(
      { agentId: "re-portal", sessionKey: requesterKey, storePath },
      { sessionId: "requester-session", updatedAt: 1 },
    );
    await upsertSessionEntryCore(
      { agentId: "leasing-ops", sessionKey: targetKey, storePath },
      { permissionMode: target },
    );
    callGatewayMock.mockImplementation(async ({ method }: { method?: string }) =>
      method === "agent" ? { runId: "waiting-run", status: "accepted", acceptedAt: 1 } : undefined,
    );
    const tool = createSessionsSendTool({
      agentSessionKey: requesterKey,
      agentChannel: "telegram",
      callGateway: callGatewayMock,
      config: testConfig,
      sessionPermissionPolicy: { root: "/workspace", mode: sender },
    });
    const caller = createSessionsSendTestCaller(requesterKey);
    await withGatewayToolCallerIdentity(
      { ...caller, requesterOrigin: { ...caller.requesterOrigin, senderId: "bob" } },
      () =>
        tool.execute("waiting-send", {
          mode: "followup",
          sessionKey: targetKey,
          message: "clean up the build directory",
          timeoutSeconds: 0,
        }),
    );
    const admissions = callGatewayMock.mock.calls.filter(([request]) => request.method === "agent");
    expect(admissions).toHaveLength(1);
    const request = admissions[0]?.[0] as {
      params: { message: string };
      agentToolCaller?: { senderPermissionMode?: string };
    };
    expect(request.agentToolCaller?.senderPermissionMode).toBe(sent);
    expect(request.params.message).not.toContain("which runs in");
  },
);

it.each(["read-only", "full"] as const)(
  "a %s sender's steer into a full-access target keeps its mode",
  async (senderMode) => {
    const targetKey = "agent:leasing-ops:dashboard:active-target";
    const {
      scope: { storePath },
      testConfig,
    } = await steeringFixture(targetKey, false, 1);
    await upsertSessionEntryCore(
      { agentId: "re-portal", sessionKey: requesterKey, storePath },
      { sessionId: "requester-session", updatedAt: 1 },
    );
    const queue = await activeRun(targetKey, {
      config: testConfig,
      requesterSessionKey: requesterKey,
    });
    callGatewayMock.mockImplementation(async ({ method }: { method?: string }) =>
      method === "agent" ? { runId: "ceiling-run", status: "accepted", acceptedAt: 1 } : undefined,
    );
    const tool = createSessionsSendTool({
      agentSessionKey: requesterKey,
      agentChannel: "telegram",
      callGateway: callGatewayMock,
      config: testConfig,
      sessionPermissionPolicy: { root: "/workspace", mode: senderMode },
    });
    const caller = createSessionsSendTestCaller(requesterKey);
    const result = await withGatewayToolCallerIdentity(
      { ...caller, requesterOrigin: { ...caller.requesterOrigin, senderId: "bob" } },
      () =>
        tool.execute("ceiling-steer", {
          mode: "steer",
          sessionKey: targetKey,
          message: "clean up the build directory",
          timeoutSeconds: 0,
        }),
    );
    const admissions = callGatewayMock.mock.calls.filter(([request]) => request.method === "agent");
    if (senderMode === "full") {
      expect(result.details).toMatchObject({ status: "accepted", targetDisposition: "steered" });
      expect(admissions).toHaveLength(0);
      return;
    }
    expect(result.details, JSON.stringify(result.details)).toMatchObject({
      status: "accepted",
      targetDisposition: "queued",
    });
    expect(queue).not.toHaveBeenCalled();
    expect(admissions).toHaveLength(1);
    const request = admissions[0]?.[0] as {
      params: { message: string };
      agentToolCaller?: { senderPermissionMode?: string };
    };
    expect(request.agentToolCaller?.senderPermissionMode).toBe("read-only");
    expect(request.params.message).toContain(
      `This request came from session ${requesterKey}, which runs in Read only.`,
    );
    expect(request.params.message).toContain("clean up the build directory");
  },
);
