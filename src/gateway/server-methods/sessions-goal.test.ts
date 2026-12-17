import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { assertNoRetainedSessionSharingReads } from "../../config/sessions/session-accessor.sqlite-diagnostics.test-support.js";
import type { SessionEntry, SessionGoal } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
import * as sessionAuthorization from "../session-sharing-authorization-async.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { resolveGatewaySessionGoal } from "../session-utils-display.js";
import { flushPendingSessionsChangedEvents } from "./session-change-event.js";
import { sessionGoalHandlers } from "./sessions-goal.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./types.js";

function expectSuccess(respond: ReturnType<typeof vi.fn>, result: unknown) {
  expect(respond).toHaveBeenCalledWith(true, result, undefined);
}

function expectFailure(respond: ReturnType<typeof vi.fn>, error: Record<string, unknown>) {
  expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining(error));
}

function expectGoal(respond: ReturnType<typeof vi.fn>, goal: Partial<SessionGoal>, extra = {}) {
  expectSuccess(
    respond,
    expect.objectContaining({ ...extra, goal: expect.objectContaining(goal) }),
  );
}

function expectUnchanged(respond: ReturnType<typeof vi.fn>, error: Record<string, unknown>) {
  expectFailure(respond, error);
  expect(readGoal()).toEqual(initialGoal());
  expect(resumeChat).not.toHaveBeenCalled();
}

const resumeChat = vi.hoisted(() => vi.fn());
// mock-isolation: Resume cases observe the continuation request without starting a model turn.
vi.mock("./chat-send-handler.js", () => ({ handleSessionGoalContinuationChat: resumeChat }));

const sessionKey = "agent:main:goal-controls";
const sessionId = "goal-controls-session";
const scope = { agentId: "main", sessionKey };
const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };

function withGoalState(run: () => Promise<void>, prepareProfileCatalog = true) {
  return withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog }, async () => {
    setRuntimeConfigSnapshot(cfg);
    await run();
  });
}

function readGoal() {
  return loadSessionEntry(scope)?.goal;
}

const initialGoal = (): SessionGoal =>
  createSessionGoalFixture("original-goal", "Finish the release checklist", { status: "paused" });

async function seedSession(patch: Partial<SessionEntry> = {}) {
  await upsertSessionEntryCore(scope, {
    sessionId,
    updatedAt: 1,
    lifecycleRevision: "goal-controls-lifecycle",
    goal: initialGoal(),
    ...patch,
  });
}

function client(scopes = ["operator.write"], profileId?: string): GatewayClient {
  const requestClient = createSessionMutationTestClient(profileId);
  requestClient.connId = "goal-controls-client";
  requestClient.connect.scopes = scopes;
  delete requestClient.authenticatedUserId;
  if (requestClient.authenticatedUserProfile) {
    requestClient.authenticatedUserProfile.displayName = "Reader";
  }
  return requestClient;
}

function operation(action: string, extra: Record<string, unknown> = {}) {
  return {
    sessionKey,
    sessionId,
    goalId: "original-goal",
    operationId: "goal-operation",
    issuedAtMs: Date.now(),
    ...(action !== "clear" ? { action } : {}),
    ...extra,
  };
}

async function invoke(
  request: Record<string, unknown>,
  options: {
    method?: "sessions.goal.update" | "sessions.goal.clear";
    client?: GatewayClient;
    commitGuard?: () => void;
    direct?: boolean;
    dedupe?: Map<string, unknown>;
    sessionMutationAuthorization?: GatewayRequestHandlerOptions["sessionMutationAuthorization"];
  } = {},
) {
  const respond = vi.fn();
  const context = {
    getRuntimeConfig: () => cfg,
    dedupe: options.dedupe ?? new Map(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    broadcastToConnIds: vi.fn(),
    logGateway: { warn: vi.fn() },
  } as unknown as GatewayRequestContext;
  const handlerOptions: GatewayRequestHandlerOptions = {
    req: gatewayRequest("goal-rpc", options.method ?? "sessions.goal.update", request),
    respond,
    context,
    client: options.client ?? client(),
    params: request,
    isWebchatConnect: () => true,
    sessionMutationAuthorization: options.sessionMutationAuthorization,
    ...(options.commitGuard ? { sessionMutationCommitGuard: options.commitGuard } : {}),
  };
  const handler = options.direct
    ? sessionGoalHandlers[handlerOptions.req.method]!
    : handleGatewayRequest;
  await handler(handlerOptions);
  if (!options.sessionMutationAuthorization) {
    assertNoRetainedSessionSharingReads();
  }
  return respond;
}

afterEach(async () => {
  await flushPendingSessionsChangedEvents();
  resumeChat.mockReset();
});

it.each([
  { outcome: "success", patch: {}, succeeds: true },
  { outcome: "early return", patch: { sessionId: "replaced-session" }, succeeds: false },
  { outcome: "operation error", patch: { goalId: "replaced-goal" }, succeeds: false },
])("releases directly acquired authorization after $outcome", ({ patch, succeeds }) =>
  withGoalState(async () => {
    await seedSession();
    const resolve = sessionAuthorization.resolveSessionMutationAuthorizationAsync;
    const release = vi.fn<() => void>();
    using resolved = vi
      .spyOn(sessionAuthorization, "resolveSessionMutationAuthorizationAsync")
      .mockImplementation(async (request) => {
        const result = await resolve(request);
        if (!result.authorization?.release) {
          throw new Error("Expected a retained Goal authorization");
        }
        release.mockImplementation(result.authorization.release);
        return { ...result, authorization: { ...result.authorization, release } };
      });
    using _ = { [Symbol.dispose]: release };
    const respond = await invoke(operation("complete", patch), { direct: true });
    if (succeeds) {
      expectGoal(respond, { status: "complete" });
    } else {
      expectUnchanged(respond, { code: "INVALID_REQUEST" });
    }
    expect(resolved).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  }, false),
);

it("leaves borrowed authorization with its dispatch owner", () =>
  withGoalState(async () => {
    await seedSession();
    const request = operation("complete");
    const resolved = await sessionAuthorization.resolveSessionMutationAuthorizationAsync({
      client: client(),
      method: "sessions.goal.update",
      requestParams: request,
      context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
    });
    if (!resolved.authorization?.release) {
      throw new Error("Expected a retained Goal authorization");
    }
    const release = vi.fn(resolved.authorization.release);
    {
      using _ = { [Symbol.dispose]: release };
      const respond = await invoke(request, {
        direct: true,
        sessionMutationAuthorization: { ...resolved.authorization, release },
      });
      expectSuccess(respond, expect.any(Object));
      expect(release).not.toHaveBeenCalled();
      expect(() => resolved.authorization?.assertCurrent()).not.toThrow();
    }
    assertNoRetainedSessionSharingReads();
  }, false));

it("edits literal objectives in the writer without chat rows and repeats a retry by state", () =>
  withGoalState(async () => {
    await seedSession();
    const objective = "clear the backlog\n/goal pause is part of the objective";
    const request = operation("edit", { objective });
    const first = await invoke(request);
    expectGoal(
      first,
      { objective, status: "paused" },
      {
        operationId: request.operationId,
        status: "updated",
      },
    );
    expectSuccess(await invoke(request), first.mock.calls[0]?.[1]);
    expect(readGoal()?.objective).toBe(objective);
    expect(await loadTranscriptEvents({ ...scope, sessionId })).toEqual([]);
    expect(resumeChat).not.toHaveBeenCalled();
  }));

it("rejects a retried clear without deleting a replacement Goal", () =>
  withGoalState(async () => {
    await seedSession();
    const request = operation("clear");
    const first = await invoke(request, { method: "sessions.goal.clear" });
    expectSuccess(first, expect.objectContaining({ status: "cleared" }));
    expect(readGoal()).toBeUndefined();
    await seedSession({ goal: { ...initialGoal(), id: "replacement-goal" } });
    const replay = await invoke(request, { method: "sessions.goal.clear" });
    expectFailure(replay, {
      details: { code: "GOAL_OPERATION_REJECTED", reason: "goal-rebound" },
    });
    expect(readGoal()?.id).toBe("replacement-goal");
  }));

it.each(["sessions.goal.update", "sessions.goal.clear"] as const)(
  "%s requires write scope and session participation before mutation or continuation",
  (method) =>
    withGoalState(async () => {
      const owner = ensureProfileForEmail("goal-owner@example.test");
      const viewer = ensureProfileForEmail("goal-viewer@example.test");
      await seedSession({
        visibility: "read-only",
        createdActor: { type: "human", source: "profile", id: owner.id },
      });
      const request = operation(method === "sessions.goal.clear" ? "clear" : "resume");
      for (const [requestClient, error] of [
        [
          client(["operator.read"], owner.id),
          { code: "FORBIDDEN", message: "missing scope: operator.write" },
        ],
        [
          client(["operator.write"], viewer.id),
          {
            details: expect.objectContaining({ code: "SESSION_PARTICIPATION_REQUIRED" }),
          },
        ],
      ] as const) {
        expectUnchanged(await invoke(request, { method, client: requestClient }), error);
      }
    }),
);

it.each([
  { name: "session generation", patch: { sessionId: "replaced-session" } },
  { name: "Goal identity", patch: { goalId: "replaced-goal" } },
  { name: "agent owner", patch: { agentId: "other" } },
])("rejects stale $name without changing state", ({ patch }) =>
  withGoalState(async () => {
    await seedSession();
    expectUnchanged(await invoke(operation("pause", patch)), { code: "INVALID_REQUEST" });
  }),
);

it("rejects a revoked caller without persisting a Goal change or receipt", () =>
  withGoalState(async () => {
    await seedSession();
    let checks = 0;
    const request = operation("complete");
    const result = await invoke(request, {
      commitGuard: () => {
        if (++checks === 2) {
          throw new SessionMutationAuthorizationChangedError({
            code: "FORBIDDEN",
            message: "caller closed",
          });
        }
      },
    });
    expectUnchanged(result, { message: "caller closed" });
    const retry = await invoke(request);
    expectGoal(retry, { status: "complete" });
  }));

it("rejects a plugin caller that does not own the session", () =>
  withGoalState(async () => {
    await seedSession({ pluginOwnerId: "owning-plugin" });
    const pluginClient: GatewayClient = {
      ...client(),
      internal: { pluginRuntimeOwnerId: "other-plugin" },
    };
    const result = await invoke(operation("complete"), { client: pluginClient });
    expectUnchanged(result, {
      code: "INVALID_REQUEST",
      message: expect.stringContaining("did not create it"),
    });
  }));

it.each([
  { case: "busy", reason: "goal-session-busy", ok: true },
  { case: "refused", reason: "other", ok: false },
])("keeps a resumed Goal active when its continuation is $case", ({ reason, ok }) =>
  withGoalState(async () => {
    await seedSession();
    resumeChat.mockImplementation(async (options: GatewayRequestHandlerOptions) => {
      options.respond(false, undefined, {
        code: "UNAVAILABLE",
        message: "session busy",
        details: { reason },
      });
    });
    const result = await invoke(operation("resume"));
    expect(result.mock.calls[0]?.slice(0, 3)).toEqual(
      ok
        ? [true, expect.objectContaining({ status: "updated" }), undefined]
        : [false, undefined, expect.objectContaining({ message: "session busy" })],
    );
    expect(result.mock.calls[0]?.[1] ?? {}).not.toHaveProperty("runId");
    expect(resumeChat).toHaveBeenCalledOnce();
    expect(readGoal()?.status).toBe("active");
    expect(await loadTranscriptEvents({ ...scope, sessionId })).toEqual([]);
  }),
);

it("replays a resumed Goal's run without reopening the Goal it completed", () =>
  withGoalState(async () => {
    await seedSession({ goal: { ...initialGoal(), status: "complete", completedAt: 5 } });
    resumeChat.mockImplementation(async (options: GatewayRequestHandlerOptions) => {
      options.respond(true, { runId: "goal-operation", status: "ok" }, undefined);
    });
    const dedupe = new Map([["chat:goal-operation", { ts: 1, ok: true, payload: {} }]]);
    const result = await invoke(operation("resume"), { dedupe });
    expect(result.mock.calls[0]?.slice(0, 3)).toEqual([
      true,
      expect.objectContaining({ status: "started", runId: "goal-operation" }),
      undefined,
    ]);
    expect(readGoal()?.status).toBe("complete");
  }));

it("keeps resumed budget windows in storage and out of Goal responses", () =>
  withGoalState(async () => {
    await seedSession({
      goal: {
        ...initialGoal(),
        status: "budget_limited",
        tokenBudget: 50,
        tokensUsed: 55,
        budgetWindow: 3,
      },
    });
    resumeChat.mockImplementation(async (options: GatewayRequestHandlerOptions) => {
      options.respond(true, { runId: "goal-operation", status: "ok" }, undefined);
    });
    const respond = await invoke(operation("resume"));
    const payload = respond.mock.calls[0]?.[1];
    expect(payload).toMatchObject({ status: "started", goal: { status: "active", tokensUsed: 0 } });
    expect(readGoal()).toMatchObject({ budgetWindow: 4, tokensUsed: 0 });
    expect(payload.goal).not.toHaveProperty("budgetWindow");
    expect(resolveGatewaySessionGoal(loadSessionEntry(scope), Date.now())).not.toHaveProperty(
      "budgetWindow",
    );
  }));
