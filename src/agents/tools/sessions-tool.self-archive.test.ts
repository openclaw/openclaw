import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import type { SessionEventOutcome } from "../../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetPermissionCeiling } from "../../auto-reply/reply/session-event-target.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { readInProcessIdleSessionReset } from "../../gateway/in-process-idle-reset.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { claimAgentRunContext, clearAgentRunContext } from "../../infra/agent-run-registry.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import * as sessionLifecycle from "../../sessions/session-controller.lifecycle.js";
import {
  beginSessionEffect,
  withSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import * as messageInjection from "../../sessions/session-controller.message-injection.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { cancelSelfSnooze } from "../../sessions/session-self-snooze.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import * as inProcessGateway from "./in-process-gateway.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { scheduleSelfReset } from "./sessions-tool-reset.js";
import { createSessionsTool } from "./sessions-tool.js";
import { withSessionToolTestCaller } from "./sessions-tool.test-helpers.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-sessions-tool-self-archive-");
const authority = (profileId: string, scopes = ["operator.write"], signal?: AbortSignal) =>
  createTestOperatorAuthority({
    profileId,
    scopes,
    signal,
  });
const patchRequest = (key: string, params: Record<string, unknown>) => ({
  method: "sessions.patch",
  params: { key, ...params },
});
const archive = (tool: ReturnType<typeof createSessionsTool>, id: string, settings = {}) =>
  tool.execute(id, { action: "patch", archived: true, ...settings });
type Admission = Awaited<ReturnType<typeof beginSessionEffect>>;
async function withAdmission<T>(admission: Admission, run: () => Promise<T>) {
  try {
    return await admission.run(run);
  } finally {
    admission.release();
  }
}

async function createArchiveSession(name: string, sessionId = `session-${name}`) {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = `agent:main:${name}`;
  const target = { agentId: "main", sessionKey, storePath };
  const update = (entry: Parameters<typeof upsertSessionEntryCore>[1], key = sessionKey) =>
    upsertSessionEntryCore({ ...target, sessionKey: key }, entry);
  await update({ sessionId, updatedAt: 1 });
  return {
    storePath,
    sessionKey,
    sessionId,
    update,
    load: () => loadSessionEntry(target),
    events: (id = sessionId, key = sessionKey) =>
      loadTranscriptEvents({ ...target, sessionKey: key, sessionId: id }),
    createTool: (callGateway: AgentToolGatewayRequestCaller) =>
      createSessionsTool({
        agentSessionKey: sessionKey,
        agentSessionId: sessionId,
        config: { session: { store: storePath } },
        callGateway,
      }),
    beginAdmission: (id = sessionId) =>
      beginSessionEffect({
        scope: storePath,
        identities: [sessionKey, id],
        assertAllowed: () => {},
      }),
    archiveRequest: patchRequest(sessionKey, { archived: true, expectedSessionId: sessionId }),
  };
}

describe("sessions tool self-snooze", () => {
  it.each([
    "quiet",
    "queued",
    "queued-after-rollover",
    "submitted",
    "aborted",
    "failed",
    "yielded",
    "rejected-replacement",
    "accepted-replacement",
  ] as const)("settles with %s", async (scenario) => {
    const { sessionKey, sessionId, storePath, createTool, update } =
      await createArchiveSession("self-snooze");
    const snoozedUntil = Date.now() + 60_000;
    const patches: unknown[] = [];
    const tool = createTool(async (request) => {
      request.sessionMutationCommitGuard?.();
      patches.push(request.params);
      return {} as never;
    });
    const continuation = inProcessGateway.runWithGatewayToolContinuationContext;
    const pending: Promise<unknown>[] = [];
    const spy = vi
      .spyOn(inProcessGateway, "runWithGatewayToolContinuationContext")
      .mockImplementation(<T>(run: () => Promise<T>, options?: { agentId?: string }) => {
        const work = continuation(run, options);
        pending.push(work);
        return work;
      });
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    try {
      await withSessionControllerOwner(operation, async () => {
        const result = await tool.execute("snooze", { action: "patch", snoozedUntil });
        expect(result.details).toMatchObject({ status: "scheduled", sessionKey });
        expect(patches).toEqual([]);
        if (scenario === "aborted") {
          operation.abortByUser();
        } else if (scenario === "failed") {
          operation.fail("run_stalled");
        } else if (scenario === "yielded") {
          operation.yield();
        } else if (scenario === "accepted-replacement") {
          await tool.execute("replace", { action: "patch", snoozedUntil: snoozedUntil + 60_000 });
        } else if (scenario === "rejected-replacement") {
          await expect(
            tool.execute("replace", { action: "patch", snoozedUntil: Date.now() - 1 }),
          ).rejects.toThrow(/future/);
        } else if (scenario !== "quiet") {
          const inputSessionId =
            scenario === "queued-after-rollover" ? "next-transcript" : sessionId;
          if (scenario === "queued-after-rollover") {
            await update({ sessionId: inputSessionId, updatedAt: Date.now() });
          }
          const recorder = createUserTurnTranscriptRecorder({
            target: {
              agentId: "main",
              sessionKey,
              sessionId: inputSessionId,
              storePath,
              sessionEntry: undefined,
            },
            input: { text: "New human input", idempotencyKey: "newer-human" },
          });
          if (scenario === "queued" || scenario === "queued-after-rollover") {
            expect(await recorder.stageApproved!({ runId: "newer", assertCurrent() {} })).toBe(
              true,
            );
            recorder.finishPendingInput!("cancelled", "failed");
            await recorder.waitForPendingInputSettlement?.();
          } else {
            expect(await recorder.persistApproved()).toBeDefined();
          }
        }
      });
      operation.complete();
      await Promise.allSettled(pending);
      expect(patches).toEqual(
        scenario === "quiet" || scenario.endsWith("replacement")
          ? [
              {
                key: sessionKey,
                snoozedUntil:
                  scenario === "accepted-replacement" ? snoozedUntil + 60_000 : snoozedUntil,
              },
            ]
          : [],
      );
    } finally {
      operation.complete();
      spy.mockRestore();
    }
  });

  it.each([
    ["ack lost after commit", null],
    ["write failed", "failed"],
    ["read unavailable", "unconfirmed"],
    ["no visible row", "unconfirmed"],
    ["manual wake before read", null],
    ["new input during read", null],
    ["transcript replaced", null],
  ] as const)("reconciles a rejected write: %s", async (scenario, outcome) => {
    const { sessionKey, sessionId, storePath, createTool, update, events, load } =
      await createArchiveSession("snooze-outcome");
    const snoozedUntil = Date.now() + 60_000;
    const calls: Array<Pick<Parameters<AgentToolGatewayRequestCaller>[0], "method" | "params">> =
      [];
    let writeSignal: AbortSignal | undefined;
    const target = { agentId: "main", storePath, sessionKey };
    const tool = createTool(async (request) => {
      calls.push({ method: request.method, params: request.params });
      if (request.method === "sessions.patch") {
        writeSignal = request.signal;
        request.sessionMutationCommitGuard?.();
        if (scenario === "ack lost after commit") {
          await update({ sessionId, snoozedUntil, updatedAt: Date.now() });
        } else if (scenario === "manual wake before read") {
          cancelSelfSnooze(target);
        }
        throw new Error("Transport failed: /private/session/path");
      }
      if (scenario === "read unavailable") {
        throw new Error("Read failed: /private/session/path");
      }
      if (scenario === "write failed" && !writeSignal?.aborted) {
        await update({ sessionId, snoozedUntil, updatedAt: Date.now() });
      }
      const row = load();
      if (scenario === "new input during read") {
        const recorder = createUserTurnTranscriptRecorder({
          target: { ...target, sessionId, sessionEntry: undefined },
          input: { text: "Keep this chat open.", idempotencyKey: "during-read" },
        });
        await recorder.persistApproved();
      }
      return {
        session:
          scenario === "no visible row"
            ? null
            : { key: sessionKey, kind: "direct", snoozedUntil: row?.snoozedUntil },
      } as never;
    });
    using continuation = vi.spyOn(inProcessGateway, "runWithGatewayToolContinuationContext");
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    try {
      await withSessionControllerOwner(operation, () =>
        tool.execute("snooze", { action: "patch", snoozedUntil }),
      );
      if (scenario === "transcript replaced") {
        await update({ sessionId: "next-transcript", updatedAt: Date.now() });
        operation.updateSessionId("next-transcript");
      }
    } finally {
      operation.complete();
    }
    await Promise.all(continuation.mock.results.map((result) => result.value));
    const recorded = await events(
      scenario === "transcript replaced" ? "next-transcript" : sessionId,
    );
    const notices = recorded.filter((event) => asNullableRecord(event)?.type === "custom_message");
    expect(notices).toEqual(
      outcome === null
        ? []
        : [
            expect.objectContaining({
              customType: "session-snooze-failed",
              display: true,
              excludeFromContext: true,
              content:
                outcome === "failed"
                  ? "The requested snooze time isn’t set. Ask OpenClaw to try again."
                  : "OpenClaw couldn’t confirm the snooze. Check whether this session is snoozed before asking for a new time.",
              details: { operation: "snooze", outcome },
            }),
          ],
    );
    expect(JSON.stringify(recorded)).not.toContain("/private/session/path");
    expect(calls).toEqual([
      patchRequest(sessionKey, { snoozedUntil }),
      ...(scenario === "manual wake before read"
        ? []
        : [{ method: "sessions.describe", params: { key: sessionKey, agentId: "main" } }]),
    ]);
    if (scenario === "ack lost after commit") {
      expect(load()?.snoozedUntil).toBe(snoozedUntil);
    } else if (scenario === "new input during read") {
      expect(JSON.stringify(recorded)).toContain("Keep this chat open.");
    }
  });

  it("rejects an effect without a requesting reply turn", async () => {
    const { createTool, beginAdmission } = await createArchiveSession("effect-without-turn");
    const gateway = vi.fn();
    await withAdmission(await beginAdmission(), async () => {
      await expect(
        createTool(gateway).execute("snooze", {
          action: "patch",
          snoozedUntil: Date.now() + 60_000,
        }),
      ).rejects.toThrow(/requesting turn/);
    });
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe("sessions tool self-reset", () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
  });

  async function scheduleReset(
    session: Awaited<ReturnType<typeof createArchiveSession>>,
    gateway: AgentToolGatewayRequestCaller,
    duringTurn: (
      operation: ReturnType<typeof createReplyOperation>,
      tool: ReturnType<typeof createSessionsTool>,
    ) => Promise<void> | void = () => {},
    message?: string,
  ) {
    const { sessionKey, sessionId, storePath } = session;
    setRuntimeConfigSnapshot({ session: { store: storePath } });
    using continuation = vi.spyOn(inProcessGateway, "runWithGatewayToolContinuationContext");
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    const tool = session.createTool(gateway);
    try {
      await withSessionControllerOwner(operation, async () => {
        const result = await tool.execute("reset", { action: "reset", sessionKey, message });
        expect(result.details).toMatchObject({ status: "scheduled", sessionKey });
        await duringTurn(operation, tool);
      });
    } finally {
      operation.complete();
    }
    await Promise.all(continuation.mock.results.map((result) => result.value));
  }

  function commitReset(request: Parameters<AgentToolGatewayRequestCaller>[0]) {
    readInProcessIdleSessionReset(request.params as object)?.onCommitted({
      lifecycleRevision: "fresh",
    });
    return {} as never;
  }

  function stubFollowUp(outcome: Partial<SessionEventOutcome> = {}) {
    return vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      id: "follow-up",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({
        status: "completed",
        executionStarted: true,
        delivered: true,
        ...outcome,
      }),
    });
  }

  it.each([
    ["quiet", 1],
    ["repeated", 1],
    ["newer user input", 1],
    ["aborted", 0],
    ["failed", 0],
  ] as const)("resets once the turn settles: %s", async (scenario, resets) => {
    const session = await createArchiveSession("self-reset");
    const { sessionKey, sessionId, storePath } = session;
    const requests: unknown[] = [];
    await scheduleReset(
      session,
      async (request) => {
        requests.push({ method: request.method, params: request.params });
        return commitReset(request);
      },
      async (operation, tool) => {
        expect(requests).toEqual([]);
        if (scenario === "repeated") {
          await tool.execute("again", { action: "reset", sessionKey });
        } else if (scenario === "newer user input") {
          const recorder = createUserTurnTranscriptRecorder({
            target: { agentId: "main", sessionKey, sessionId, storePath, sessionEntry: undefined },
            input: { text: "Wait, one more thing", idempotencyKey: "newer-human" },
          });
          expect(await recorder.persistApproved()).toBeDefined();
        } else if (scenario === "aborted") {
          operation.abortByUser();
        } else if (scenario === "failed") {
          operation.fail("run_stalled");
        }
      },
    );
    expect(requests).toEqual(
      Array.from({ length: resets }, () => ({
        method: "sessions.reset",
        params: { key: sessionKey, reason: "reset" },
      })),
    );
  });

  it("hands the latest message to the fresh session within the turn's own limits", async () => {
    const session = await createArchiveSession("reset-message");
    const { sessionKey, sessionId } = session;
    await session.update({ sessionId, permissionMode: "full", updatedAt: 2 });
    const followUp = stubFollowUp();
    vi.spyOn(messageInjection, "readReplyOperationPermissionCeiling").mockReturnValue("guarded");
    const settings = { permissionMode: "workspace" as const };
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        sessionEventToolsAllow: ["read", "sessions"],
        sessionEventSettings: settings,
      },
      () =>
        scheduleReset(
          session,
          async (request) => {
            expect(followUp).not.toHaveBeenCalled();
            return commitReset(request);
          },
          async (_operation, tool) => {
            await tool.execute("again", { action: "reset", sessionKey, message: "Ship the docs" });
          },
          "Superseded",
        ),
    );
    expect(followUp).toHaveBeenCalledExactlyOnceWith(
      "You reset this session and left this for the fresh one:\n\nShip the docs",
      expect.objectContaining({ agentId: "main", sessionKey, source: "tool_handoff" }),
    );
    const { expectedTarget, expectedConversation } = followUp.mock.calls[0]![1];
    const target = expectedTarget!;
    expect(expectedConversation).toEqual({ lifecycleRevision: "fresh" });
    expect(target).toMatchObject({ toolsAllow: ["read", "sessions"], settings });
    expect(readSessionEventTargetPermissionCeiling(target)).toBe("guarded");
  });

  it.each([
    ["webchat", { channel: "webchat" }],
    ["telegram", undefined],
  ])("answers in the conversation that asked: %s", async (turnSourceChannel, route) => {
    const session = await createArchiveSession("reset-route");
    const { sessionKey, sessionId } = session;
    const stored = { channel: "telegram", to: "-100", accountId: "ops", threadId: "7" };
    await session.update({
      sessionId,
      delivery: {
        kind: "external",
        route: {
          channel: "telegram",
          accountId: "ops",
          target: { to: "-100" },
          thread: { id: "7" },
        },
        context: stored,
        origin: { provider: "telegram" },
      },
      updatedAt: 2,
    });
    const followUp = stubFollowUp();
    await withGatewayToolCallerIdentity({ agentId: "main", sessionKey, turnSourceChannel }, () =>
      scheduleReset(session, async (request) => commitReset(request), undefined, "Continue"),
    );
    const options = followUp.mock.calls[0]![1];
    expect(options.expectedTarget?.deliveryContext).toMatchObject(stored);
    expect(options.deliveryContext).toEqual(route);
  });

  it("rejects a message for another session", async () => {
    const session = await createArchiveSession("reset-other");
    const otherKey = "agent:main:reset-other-target";
    await session.update({ sessionId: "other", updatedAt: 1 }, otherKey);
    const gateway = vi.fn(async () => ({}) as never);
    const tool = createSessionsTool({
      agentSessionKey: session.sessionKey,
      config: {
        session: { store: session.storePath },
        tools: { sessions: { visibility: "agent" } },
      },
      callGateway: gateway,
    });
    await expect(
      tool.execute("reset", { action: "reset", sessionKey: otherKey, message: "Go" }),
    ).rejects.toThrow(/current session/);
    expect(gateway).not.toHaveBeenCalledWith(expect.objectContaining({ method: "sessions.reset" }));
  });

  it("waits for a competing turn after the requesting turn", async () => {
    const session = await createArchiveSession("reset-competing");
    const { sessionKey } = session;
    const competing = await session.beginAdmission();
    const gateway = vi.fn(async (request: Parameters<AgentToolGatewayRequestCaller>[0]) =>
      commitReset(request),
    );
    const waiting = createDeferredCore();
    const capture = sessionLifecycle.captureSessionControllerSettlement;
    vi.spyOn(sessionLifecycle, "captureSessionControllerSettlement").mockImplementation(
      (params) => {
        const settlement = capture(params);
        if (settlement) {
          waiting.resolve();
        }
        return settlement;
      },
    );
    const settled = scheduleReset(session, gateway as AgentToolGatewayRequestCaller);
    try {
      await waiting.promise;
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      competing.release();
    }
    await settled;
    expect(gateway).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: { key: sessionKey, reason: "reset" } }),
    );
  });

  it("waits again when work arrives before the reset takes the chat", async () => {
    const session = await createArchiveSession("reset-busy");
    const followUp = stubFollowUp();
    let attempts = 0;
    let arrived: Admission | undefined;
    await scheduleReset(
      session,
      async (request) => {
        attempts += 1;
        if (attempts === 1) {
          arrived = await session.beginAdmission();
          readInProcessIdleSessionReset(request.params as object)?.onBusy();
          setImmediate(() => arrived?.release());
          throw new Error("still active");
        }
        expect(arrived?.isActive()).toBe(false);
        return commitReset(request);
      },
      undefined,
      "Continue",
    );
    expect(attempts).toBe(2);
    expect(followUp).toHaveBeenCalledOnce();
    expect(await session.events()).toEqual([]);
  });

  const failed = "Transport failed: /private/session/path";
  it.each([
    [
      "refused",
      () => {
        throw new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: "Restore it before starting new work.",
        });
      },
      {},
      0,
      "This session wasn’t reset: Restore it before starting new work.",
    ],
    [
      "failed",
      () => {
        throw new Error(failed);
      },
      {},
      0,
      expect.stringContaining("couldn’t confirm the scheduled reset"),
    ],
    [
      "already reset by someone else",
      (request: Parameters<AgentToolGatewayRequestCaller>[0]) => {
        readInProcessIdleSessionReset(request.params as object)?.onSuperseded();
        throw new Error(failed);
      },
      {},
      0,
      expect.stringContaining("couldn’t start the follow-up message"),
    ],
    [
      "skipped by its owner",
      () => ({}) as never,
      {},
      0,
      expect.stringContaining("couldn’t confirm the scheduled reset"),
    ],
    [
      "acknowledgement lost",
      (request: Parameters<AgentToolGatewayRequestCaller>[0]) => {
        commitReset(request);
        throw new Error(failed);
      },
      {},
      1,
      undefined,
    ],
    [
      "follow-up never started",
      commitReset,
      { status: "failed", executionStarted: false, error: failed },
      1,
      expect.stringContaining("couldn’t start the follow-up message"),
    ],
    [
      "follow-up canceled while waiting",
      commitReset,
      { status: "cancelled", executionStarted: false },
      1,
      expect.stringContaining("canceled before it started"),
    ],
    [
      "follow-up failed while running",
      commitReset,
      { status: "failed", executionStarted: true, error: failed },
      1,
      undefined,
    ],
  ] as const)("reports only what did not happen: %s", async (_, reset, outcome, sent, notice) => {
    const session = await createArchiveSession("reset-outcome");
    const followUp = stubFollowUp(outcome);
    await scheduleReset(session, async (request) => reset(request), undefined, "Continue");
    expect(followUp).toHaveBeenCalledTimes(sent);
    const recorded = await session.events();
    const notices = recorded.filter((event) => asNullableRecord(event)?.type === "custom_message");
    expect(notices).toEqual(
      notice
        ? [expect.objectContaining({ content: notice, display: true, excludeFromContext: true })]
        : [],
    );
    expect(JSON.stringify(recorded)).not.toContain("/private/session/path");
  });

  it("refuses to hand off from a scheduled turn in an ordinary chat", async () => {
    const session = await createArchiveSession("reset-scheduled");
    const { sessionKey } = session;
    const runId = "scheduled-self-reset";
    claimAgentRunContext(runId, { agentId: "main", sessionKey, sessionEventScheduledOrigin: true });
    const gateway = vi.fn();
    try {
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          operationalRunInstance: createOperationalRunInstanceRef(runId),
        },
        () =>
          expect(scheduleReset(session, gateway, undefined, "Continue")).rejects.toThrow(
            /automation run/,
          ),
      );
    } finally {
      clearAgentRunContext(runId);
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["agent:main:dashboard:incognito-private", undefined, /incognito/],
    ["agent:main:cron:job:run:1", "Continue", /automation run/],
    ["agent:main:reset-without-turn", undefined, /requesting turn/],
  ])("refuses %s", async (key, message, error) => {
    const session = await createArchiveSession("reset-refused");
    await session.update({ sessionId: "refused", updatedAt: 1 }, key);
    const gateway = vi.fn();
    await expect(
      scheduleSelfReset({
        cfg: { session: { store: session.storePath } },
        key,
        agentId: "main",
        agentScope: {},
        message,
        inProcessGatewayAvailable: true,
        callGateway: gateway,
      }),
    ).rejects.toThrow(error);
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe("sessions tool self-archive", () => {
  it.each(["current", "replaced"])(
    "reports an unconfirmed deferred archive only to its authorized original generation (%s)",
    async (scenario) => {
      const replaced = scenario === "replaced";
      const controller = new AbortController();
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
      client.internal = {
        ...client.internal,
        operatorRunAuthority: authority("archive-requester", undefined, controller.signal),
      };
      const { storePath, sessionKey, sessionId, createTool, beginAdmission, update, events } =
        await createArchiveSession("archive-failure");
      const otherKey = "agent:main:other-session";
      await update({ sessionId: "other-session-id", updatedAt: 1 }, otherKey);
      const callGateway = vi.fn(async () => {
        if (replaced) {
          await update({ sessionId: "replacement-session-id", updatedAt: 2 });
        }
        throw new Error("Transport failed: Bearer synthetic-private-token /private/session/path");
      });
      const continueInGateway = inProcessGateway.runWithGatewayToolContinuationContext;
      const pending: Promise<unknown>[] = [];
      const continuation = vi
        .spyOn(inProcessGateway, "runWithGatewayToolContinuationContext")
        .mockImplementation(<T>(run: () => Promise<T>) => {
          const work = continueInGateway(run);
          pending.push(work);
          return work;
        });
      const admission = await beginAdmission();
      try {
        let writerActive = true;
        const result = await withPluginRuntimeGatewayRequestScope(
          { client, isWebchatConnect: () => false },
          () =>
            withOwnedSessionTranscriptWrites(
              {
                sessionTarget: { agentId: "main", storePath, sessionKey, sessionId },
                assertCommitAllowed: () => {
                  if (!writerActive) {
                    throw new Error("model writer settled");
                  }
                },
                withTranscriptWrite: async (run) => await run(),
              },
              async () => await archive(createTool(callGateway as never), "archive-failure"),
            ),
        );
        writerActive = false;
        expect(result.details).toMatchObject({ status: "scheduled", sessionKey });
        expect(callGateway).not.toHaveBeenCalled();
        admission.release();
        await Promise.allSettled(pending);

        expect(callGateway).toHaveBeenCalledTimes(1);
        const recorded = await events(replaced ? "replacement-session-id" : sessionId);
        if (scenario !== "current") {
          expect(recorded).toEqual([]);
        } else {
          expect(recorded).toContainEqual(
            expect.objectContaining({
              type: "custom_message",
              customType: "session-archive-failed",
              content:
                "The scheduled session archive could not be confirmed. Check whether this session is archived before trying again.",
              display: true,
              excludeFromContext: true,
              details: { operation: "archive", outcome: "unconfirmed" },
            }),
          );
          expect(JSON.stringify(recorded)).not.toContain("synthetic-private-token");
          expect(JSON.stringify(recorded)).not.toContain("/private/session/path");
        }
        expect(await events("other-session-id", otherKey)).toEqual([]);
      } finally {
        admission.release();
        continuation.mockRestore();
      }
    },
  );

  it("returns success before a detached dynamic-tool self-archive commits", async () => {
    const { sessionKey, sessionId, createTool, beginAdmission, archiveRequest, update, load } =
      await createArchiveSession("detached-self-archive");
    const runAbort = new AbortController();
    const archiveAbort = new Error("archive stopped the active turn");
    const callGateway = vi.fn(async () => {
      await update({ sessionId, updatedAt: 2, archivedAt: Date.now() });
      runAbort.abort(archiveAbort);
      return { ok: true };
    });
    const tool = createTool(callGateway as never);
    const admission = await beginAdmission();

    try {
      const projected = await Promise.race([
        archive(tool, "archive-current"),
        new Promise<never>((_resolve, reject) => {
          runAbort.signal.addEventListener("abort", () => reject(archiveAbort), {
            once: true,
          });
        }),
      ]);

      expect(projected.details).toMatchObject({ status: "scheduled", sessionKey });
      expect(callGateway).not.toHaveBeenCalled();
      expect(load()).not.toHaveProperty("archivedAt");
    } finally {
      admission.release();
    }

    await vi.waitFor(() => {
      expect(callGateway).toHaveBeenCalledExactlyOnceWith(archiveRequest);
      expect(load()).toHaveProperty("archivedAt");
    });
  });

  it("rejects a mixed self-archive before unpinning or scheduling any deferred mutation", async () => {
    const session = await createArchiveSession("mixed-personal-pin");
    const call = vi.fn();
    using continuation = vi.spyOn(inProcessGateway, "runWithGatewayToolContinuationContext");
    await withAdmission(await session.beginAdmission(), async () => {
      await expect(archive(session.createTool(call), "mixed", { pinned: false })).rejects.toThrow(
        /pinned separately/,
      );
    });
    expect(continuation).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(session.load()).not.toHaveProperty("archivedAt");
  });

  it("applies other self-patch settings before the deferred archive", async () => {
    const { sessionKey, sessionId, createTool, beginAdmission, archiveRequest } =
      await createArchiveSession("archive-patch");
    const labelRequest = patchRequest(sessionKey, {
      label: "Finished research",
      expectedSessionId: sessionId,
    });
    const callGateway = vi.fn(async () => ({ ok: true }));
    const tool = createTool(callGateway as never);
    const admission = await beginAdmission();

    await withAdmission(admission, async () => {
      const result = await archive(tool, "archive-and-label", { label: "Finished research" });
      expect(result.details).toMatchObject({ status: "scheduled", sessionKey });
      expect(callGateway).toHaveBeenCalledExactlyOnceWith(labelRequest);
    });

    await vi.waitFor(() => {
      expect(callGateway.mock.calls).toEqual([[labelRequest], [archiveRequest]]);
    });
  });

  it("does not apply a deferred archive to a replacement session", async () => {
    const { createTool, beginAdmission, update, load } = await createArchiveSession(
      "archive-replacement",
      "session-before-reset",
    );
    const callGateway = vi.fn(async () => ({ ok: true }));
    const tool = createTool(callGateway as never);
    const admission = await beginAdmission();
    let replacementAdmission: Admission | undefined;

    await withAdmission(admission, async () => {
      await archive(tool, "archive-before-reset");
      await update({ sessionId: "session-after-reset", updatedAt: 2 });
      replacementAdmission = await beginAdmission("session-after-reset");
    });

    try {
      await nextTurn();
      expect(callGateway).not.toHaveBeenCalled();
      expect(load()).toMatchObject({ sessionId: "session-after-reset" });
      expect(load()).not.toHaveProperty("archivedAt");
    } finally {
      replacementAdmission?.release();
    }
  });

  it.each([
    { race: false, name: "waits for a competing turn before applying a scheduled archive" },
    { race: true, name: "retries a scheduled archive when a turn races the gateway mutation" },
  ])("$name", async ({ race }) => {
    const { sessionKey, createTool, beginAdmission, archiveRequest } = await createArchiveSession(
      race ? "archive-retry" : "archive-competing",
    );
    let competingAdmission: Admission | undefined;
    const callGateway = vi.fn(async () => {
      if (race && !competingAdmission) {
        competingAdmission = await beginAdmission();
        throw Object.assign(new Error("Session did not finish stopping."), { retryable: true });
      }
      return { ok: true };
    });
    const tool = createTool(callGateway as never);
    const currentAdmission = await beginAdmission();
    if (!race) {
      competingAdmission = await beginAdmission();
    }

    try {
      await withAdmission(currentAdmission, async () => {
        const result = await archive(
          tool,
          race ? "archive-after-race" : "archive-after-competition",
        );
        expect(result.details).toMatchObject({ status: "scheduled", sessionKey });
      });
      if (race) {
        await vi.waitFor(() => {
          expect(callGateway).toHaveBeenCalledTimes(1);
          expect(competingAdmission).toBeDefined();
        });
      } else {
        await nextTurn();
        expect(callGateway).not.toHaveBeenCalled();
      }
    } finally {
      currentAdmission.release();
      competingAdmission?.release();
    }

    await vi.waitFor(() => {
      expect(callGateway).toHaveBeenCalledTimes(race ? 2 : 1);
      expect(callGateway).toHaveBeenLastCalledWith(archiveRequest);
    });
  });
});

it.each([false, true])(
  "withholds and rejects Stop when disabled by the host (sender is owner: %s)",
  async (senderIsOwner) => {
    const callGateway = vi.fn();
    const tool = createSessionsTool({
      agentSessionKey: "agent:main:main",
      senderIsOwner,
      sessionControlAuthority: authority("collector-requester"),
      stopAllowed: false,
      callGateway,
    });
    expect(tool.parameters).toMatchObject({
      properties: {
        action: { enum: expect.not.arrayContaining(["stop"]) },
        archived: { type: "boolean" },
      },
    });
    expect(tool.parameters).not.toHaveProperty("properties.runId");
    expect(tool.parameters).not.toHaveProperty("properties.clearQueued");
    await expect(
      tool.execute("collector-stop", {
        action: "stop",
        sessionKey: "agent:main:dashboard:target",
      }),
    ).rejects.toThrow(/unavailable to non-interactive collectors/);
    expect(callGateway).not.toHaveBeenCalled();
  },
);

const sessionKey = "agent:main:main";
describe("sessions tool ownership", () => {
  it.each(["assignment", "rename", "sandbox"])(
    "explains archive unavailability as current authority context (%s)",
    async (surface) => {
      const tool = createSessionsTool({
        senderIsOwner: false,
        sandboxSessionRenameOnly: surface === "sandbox",
        sessionControlAuthority:
          surface === "rename"
            ? authority("rename-requester", ["operator.sessions.write"])
            : undefined,
      });
      if (surface === "sandbox") {
        expect(tool.description).toContain(
          "Archive and restore are unavailable in this authority context.",
        );
        expect(tool.parameters).not.toHaveProperty("properties.archived");
        return;
      }
      expect(tool.description).toContain(
        "Turns without owner authority are limited when the action runs.",
      );
      await expect(tool.execute("archive", { action: "patch", archived: true })).rejects.toThrow(
        surface === "rename" ? /current operator write grant/ : /Only assign_owner/,
      );
    },
  );

  it.each([true, false])("assigns an owner with operator controls: %s", async (controls) => {
    const controller = new AbortController();
    const runAuthority = controls
      ? authority("profile-requester", undefined, controller.signal)
      : undefined;
    const actor = controls
      ? { type: "agent", id: "main" }
      : { type: "human", id: "profile-colin", label: "Colin" };
    const callGateway = vi.fn<AgentToolGatewayRequestCaller>().mockResolvedValue({
      ok: true,
      key: sessionKey,
      owner: {
        actor,
        assignedBy: { type: "agent", id: "main" },
        assignedAt: 10,
      },
    });
    await withSessionToolTestCaller(async () => {
      const tool = createSessionsTool({
        senderIsOwner: false,
        agentSessionKey: sessionKey,
        config: {},
        callGateway: callGateway as never,
      });
      const args = { action: "assign_owner", ownerType: actor.type, ownerId: actor.id };
      const assigned = await tool.execute("assign", args);
      expect(assigned.details).toMatchObject({ status: "updated", owner: actor });
      expect(callGateway).toHaveBeenCalledExactlyOnceWith({
        method: "sessions.assignOwner",
        params: { key: sessionKey, owner: { type: actor.type, id: actor.id } },
        agentToolCaller: { agentId: "main", sessionKey },
      });
      if (!controls) {
        expect(assigned).toMatchObject({
          content: [{ type: "text", text: expect.stringContaining('"label":"Colin"') }],
        });
        return;
      }
      expect(tool.parameters).toHaveProperty(
        "properties.action.enum",
        expect.arrayContaining(["patch", "stop", "assign_owner"]),
      );
      for (const denied of [
        { action: "group_set", names: [] },
        { action: "patch", archived: true, model: "other" },
      ]) {
        await expect(tool.execute("settings-denied", denied)).rejects.toThrow(
          /only permits archive, restore, snooze, wake, and stop/,
        );
      }
      expect(callGateway).toHaveBeenCalledOnce();
    }, runAuthority);
  });

  it.each([
    [false, "assign_owner", sessionKey, "requires an admitted agent turn"],
    [false, "patch", sessionKey, "Only assign_owner is available to non-owner callers"],
    [
      true,
      "assign_owner",
      "agent:main:dashboard:incognito-private",
      "Session not visible from session tools",
    ],
    [true, "assign_owner", "agent:other:main", "Session status visibility is restricted"],
  ] as const)(
    "non-owner admitted=%s action=%s target=%s rejects: %s",
    async (admitted, action, target, error) => {
      const callGateway = vi.fn();
      const tool = createSessionsTool({
        agentSessionKey: sessionKey,
        senderIsOwner: false,
        config: admitted ? { tools: { sessions: { visibility: "agent" } } } : {},
        callGateway,
      });
      const invoke = () =>
        tool.execute("denied", {
          action,
          sessionKey: target,
          ownerType: "human",
          ownerId: "profile-colin",
          senderIsOwner: true,
        });
      await expect(admitted ? withSessionToolTestCaller(invoke) : invoke()).rejects.toThrow(error);
      expect(callGateway).not.toHaveBeenCalled();
    },
  );
});

it("patches and clears sidebar title, icon, group, status, attention, and archive state", async () => {
  const callGateway = vi.fn(async () => ({ ok: true }));
  const tool = createSessionsTool({
    agentSessionKey: "agent:main:main",
    agentSessionId: "session-main",
    config: {},
    callGateway: callGateway as never,
  });

  const settings = {
    label: "Waiting on staging",
    icon: "🦞",
    group: "P1 issues from beta feedback",
    statusNote: "Blocked: need the staging password",
    attention: "key",
    ttlMinutes: 45,
    archived: true,
  };
  await tool.execute("declare", { action: "patch", ...settings });
  await tool.execute("clear", {
    action: "patch",
    label: "",
    icon: "",
    group: "",
    attention: "clear",
  });
  await tool.execute("clear-null", { action: "patch", group: null });

  await tool.execute("wake", { action: "patch", snoozedUntil: null });
  const { group, ...unchanged } = settings;
  expect(callGateway.mock.calls).toEqual(
    [
      { ...unchanged, category: group, expectedSessionId: "session-main" },
      { label: null, icon: null, category: null, attention: null },
      { category: null },
      { snoozedUntil: null, expectedSessionId: "session-main" },
    ].map((params) => [patchRequest(sessionKey, params)]),
  );
});
