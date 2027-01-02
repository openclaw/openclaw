import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi, onTestFinished } from "vitest";
import type WebSocket from "ws";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import { resolveReplySessionInitializationOptions } from "../auto-reply/reply/session-initialization-admission.js";
import { initSessionState } from "../auto-reply/reply/session.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  resolveSessionEntryAccessTarget,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  captureSessionControllerSettlement,
  isSessionControllerWorkActive,
} from "../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createMentionInbox } from "./mention-inbox.js";
import * as chatInputAdmission from "./server-methods/chat-send-local-input.js";
import * as chatSession from "./server-methods/chat-send-session.js";
import { identifiedClient } from "./server-methods/sessions-sharing.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";
import { waitForCreatedSessionRun } from "./server.sessions.create.projects.test-support.js";
import {
  setupSessionCreateTestHarness,
  dashboardTitleGenerationMocks,
  dashboardTitleScheduleMocks,
  actualDashboardTitleScheduler,
  requireNonEmptyString,
  withFixedOwnerSessionStore,
} from "./server.sessions.create.test-support.js";
import { rememberPreparedSessionTitle, sessionTitleRequests } from "./session-title-state.js";
import type { GatewaySessionRow, SessionsListResult } from "./session-utils.types.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import {
  dispatchInboundMessageMock,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import {
  createCompactedSessionFixture,
  directSessionReq,
  getGatewayConfigModule,
  sessionStoreEntry,
  sessionHookMocks,
  sessionLifecycleHookMocks,
  seedSessionTranscript,
} from "./test/server-sessions.test-helpers.js";

const {
  createSessionStoreDir,
  openClient,
  createSelectedGlobalSessionStore,
  resetConfiguredGlobalAgentSessionStore,
} = setupSessionCreateTestHarness();

type CreatedSessionPayload = {
  key?: string;
  sessionId?: string;
  entry?: SessionEntry;
  runStarted?: boolean;
  runId?: string;
};

async function createDashboard(ws: WebSocket, key: string) {
  const created = await rpcReq<CreatedSessionPayload>(ws, "sessions.create", {
    agentId: "main",
    key,
  });
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  return created;
}

async function sendTitleTurn(ws: WebSocket, sessionKey: string, idempotencyKey: string) {
  const sent = await rpcReq(ws, "chat.send", {
    sessionKey,
    message: "Help me plan the release",
    idempotencyKey,
  });
  expect(sent.ok, JSON.stringify(sent.error)).toBe(true);
}

function observeTitle(storePath: string, key: string, persisted: { resolve: () => void }) {
  return sessionChanges.subscribe((change) => {
    if (
      "sessionKey" in change &&
      change.sessionKey === key &&
      loadSessionEntry({ agentId: "main", sessionKey: key, storePath })?.displayName
    ) {
      persisted.resolve();
    }
  });
}

function resetSelectedStore() {
  testState.sessionStorePath = undefined;
  testState.sessionConfig = undefined;
  testState.agentsConfig = undefined;
}

async function selectedGlobalFixture() {
  const stores = await createSelectedGlobalSessionStore();
  const target = (agentId: "main" | "work") => ({
    agentId,
    sessionKey: "global",
    storePath: agentId === "main" ? stores.mainStorePath : stores.workStorePath,
  });
  return {
    ...stores,
    read: (agentId: "main" | "work") => loadSessionEntry(target(agentId)),
    seed: (agentId: "main" | "work", id: string, entry?: Partial<SessionEntry>) =>
      writeSessionStore({
        ...target(agentId),
        entries: { global: sessionStoreEntry(id, entry) },
      }),
    transcript: (agentId: "main" | "work", sessionId: string, content: string) =>
      seedSessionTranscript({
        ...target(agentId),
        sessionId,
        messages: [{ role: "user", content }],
      }),
  };
}

function holdTitleDispatch() {
  const started = createDeferredCore();
  const pending = createDeferredCore();
  let finished = false;
  dispatchInboundMessageMock.mockImplementationOnce(async ({ replyOptions }) => {
    const runId = requireNonEmptyString(replyOptions?.runId, "reply run id");
    replyOptions?.onAgentRunStart?.(runId);
    emitAgentEvent({ runId, stream: "assistant", data: { text: "Planning the release" } });
    started.resolve();
    await pending.promise;
    finished = true;
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
  });
  return { started: started.promise, finish: pending.resolve, isFinished: () => finished };
}

test("chat.send deletes a session before its pending dashboard title finishes", async () => {
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  let deletionCleanup: Promise<unknown> | undefined;
  let titleCompletion: Promise<boolean> | undefined;
  let dispatchAdmissionsReleased: Promise<void> | undefined;
  const scheduleTitle = await actualDashboardTitleScheduler();
  dashboardTitleScheduleMocks.schedule.mockImplementationOnce((params, turn) => {
    dispatchAdmissionsReleased = captureSessionControllerSettlement({
      scope: params.storePath,
      identities: [params.sessionKey, params.admittedSessionId],
    });
    scheduleTitle(params, turn);
  });
  const dispatch = holdTitleDispatch();
  let finishTitle: (() => void) | undefined;
  const { promise: titleStarted, resolve: markTitleStarted } = createDeferredCore();
  dashboardTitleGenerationMocks.generate.mockImplementationOnce(async () => {
    markTitleStarted();
    await new Promise<void>((resolve) => {
      finishTitle = resolve;
    });
    return "Generated Dashboard Title";
  });
  try {
    const created = await createDashboard(ws, "agent:main:dashboard:title-order");
    const sessionKey = requireNonEmptyString(created.payload?.key, "created session key");

    await sendTitleTurn(ws, sessionKey, "post-dispatch-dashboard-title");
    await Promise.all([dispatch.started, titleStarted]);
    titleCompletion = sessionTitleRequests.get({
      storePath,
      sessionKey,
      sessionId: requireNonEmptyString(created.payload?.sessionId, "created session id"),
    });
    expect(titleCompletion).toBeDefined();
    dispatch.finish();
    expect(dispatchAdmissionsReleased).toBeDefined();
    await dispatchAdmissionsReleased;
    expect(isSessionControllerWorkActive(storePath, [sessionKey])).toBe(false);

    const deletion = rpcReq<{ deleted: boolean }>(ws, "sessions.delete", {
      key: sessionKey,
    });
    deletionCleanup = deletion.catch(() => {});
    const deleted = await deletion;
    expect(deleted.ok, JSON.stringify(deleted.error)).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    expect(loadSessionEntry({ agentId: "main", sessionKey, storePath })).toBeUndefined();

    finishTitle?.();
    await expect(titleCompletion).resolves.toBe(false);
    expect(loadSessionEntry({ agentId: "main", sessionKey, storePath })).toBeUndefined();
  } finally {
    dispatch.finish();
    finishTitle?.();
    await titleCompletion;
    await deletionCleanup;
    ws.close();
  }
});

test("chat.send names its session before startup or progress", async ({ signal }) => {
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const dispatchStarted = createDeferredCore();
  const titlePersisted = createDeferredCore();
  const dispatchPending = createDeferredCore();
  let dispatchFinished = false;
  let stopTitleObserver = () => {};
  let sessionKey: string | undefined;
  dashboardTitleGenerationMocks.generate.mockResolvedValue("Generated Dashboard Title");
  dispatchInboundMessageMock.mockImplementationOnce(async ({ replyOptions }) => {
    dispatchStarted.resolve();
    await dispatchPending.promise;
    dispatchFinished = true;
    const runId = requireNonEmptyString(replyOptions?.runId, "reply run id");
    replyOptions?.onAgentRunStart?.(runId);
    emitAgentEvent({ runId, stream: "assistant", data: { text: "Planning the release" } });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
  });
  try {
    const created = await createDashboard(ws, "agent:main:dashboard:title-before-reply");
    sessionKey = requireNonEmptyString(created.payload?.key, "created session key");
    stopTitleObserver = observeTitle(storePath, sessionKey, titlePersisted);
    await sendTitleTurn(ws, sessionKey, "dashboard-title-before-reply");
    await dispatchStarted.promise;
    await withinTest(titlePersisted.promise, signal);
    expect(dispatchFinished).toBe(false);
    const listed = await rpcReq<SessionsListResult>(ws, "sessions.list", { agentId: "main" });
    expect(listed.payload?.sessions.find((row) => row.key === sessionKey)?.displayName).toBe(
      "Generated Dashboard Title",
    );
  } finally {
    stopTitleObserver();
    const released = captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey],
    });
    dispatchPending.resolve();
    await released;
    ws.close();
  }
});

test("sessions.create schedules a title review only for the draft the Gateway titled", async () => {
  const { storePath } = await createSessionStoreDir();
  const owner = ensureProfileForEmail("title-review@example.test");
  const client: GatewayClient = { ...identifiedClient(owner.id), connId: "title-review" };
  const draft = { agentId: "main", message: "Plan the release", title: "Prepared title" };
  const create = async (
    suffix: string,
    { connId = "title-review", message = draft.message, displayName = draft.title } = {},
  ) => {
    rememberPreparedSessionTitle({ connId: "title-review", ...draft });
    const key = `agent:main:${suffix}`;
    const created = await directSessionReq(
      "sessions.create",
      { agentId: "main", key, displayName, message },
      { client: { ...client, connId } },
    );
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    const entry = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
    expect(entry?.displayName).toBe(displayName);
    return entry;
  };
  const review = "$titleReviewPending";
  try {
    expect(await create("dashboard:setting-off")).not.toHaveProperty([review]);
    testState.sessionConfig = { refineTitles: true };
    await (await getGatewayConfigModule()).writeConfigFile(loadGatewayTestConfig());
    expect(await create("dashboard:prepared")).toHaveProperty([review], true);
    for (const [suffix, change] of [
      ["dashboard:own-title", { displayName: "Caller title" }],
      ["dashboard:other-draft", { message: "Book the offsite" }],
      ["dashboard:other-connection", { connId: "title-review-2" }],
      ["ios-chat", {}],
    ] as const) {
      expect(await create(suffix, change), suffix).not.toHaveProperty([review]);
    }
  } finally {
    testState.sessionConfig = undefined;
  }
});

test.for([false, true])(
  "chat.send saves a title on the first iOS turn (runtime approval: %s)",
  async (gated, { signal }) => {
    using approval = vi.spyOn(chatInputAdmission, "requiresRuntimeApprovedChatInput");
    approval.mockReturnValue(gated);
    const { storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:ios-first-chat";
    const scope = { storePath, agentId: "main", sessionKey };
    await upsertSessionEntryCore(
      { ...scope, sessionKey: "agent:main:main" },
      sessionStoreEntry("main-session"),
    );
    const { ws } = await openClient();
    onTestFinished(() => closeGatewayTestWebSocket(ws));
    const saved = createDeferredCore();
    onTestFinished(observeTitle(storePath, sessionKey, saved));
    const approved = createDeferredCore();
    dispatchInboundMessageMock.mockImplementationOnce(async ({ cfg, ctx, replyOptions }) => {
      try {
        const binding = await initSessionState({
          ...resolveReplySessionInitializationOptions(replyOptions),
          cfg,
          ctx: finalizeInboundContext(ctx),
          commandAuthorized: true,
        });
        replyOptions?.onSessionPrepared?.(binding);
        expect(dashboardTitleScheduleMocks.schedule).not.toHaveBeenCalled();
        const input = await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
        expect(input?.admission.sessionId).toBe(binding.sessionId);
        approved.resolve();
      } catch (error) {
        approved.reject(error);
        throw error;
      }
      return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
    });
    const text = "Plan the release agenda";
    const attachment = { mimeType: "text/plain", content: Buffer.from(text).toString("base64") };
    const sent = await rpcReq(ws, "chat.send", {
      sessionKey,
      idempotencyKey: `ios-first-send-${gated}`,
      message: gated ? "" : text,
      attachments: gated ? [attachment] : [],
    });
    expect(sent.ok, JSON.stringify(sent.error)).toBe(true);
    await withinTest(Promise.all([approved.promise, saved.promise]), signal);
    expect(dashboardTitleGenerationMocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: text }),
    );
    expect(loadSessionEntry(scope)?.displayName).toBe("Generated Dashboard Title");
  },
);

test("chat.send retries a title that failed during its turn once that turn settles", async () => {
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const sessionKey = "agent:main:dashboard:title-retry-after-turn";
  let stopTitleObserver = () => {};
  const dispatch = holdTitleDispatch();
  const firstLabelFailed = createDeferredCore();
  const titlePersisted = createDeferredCore();
  const retriedAfterTurn: boolean[] = [];
  dashboardTitleGenerationMocks.generate
    .mockImplementationOnce(async () => {
      firstLabelFailed.resolve();
      throw new Error("conversation label generation failed (primary fallback)");
    })
    .mockImplementationOnce(async () => {
      retriedAfterTurn.push(dispatch.isFinished());
      return "Generated Dashboard Title";
    });
  try {
    await createDashboard(ws, sessionKey);
    stopTitleObserver = observeTitle(storePath, sessionKey, titlePersisted);
    await sendTitleTurn(ws, sessionKey, "dashboard-title-retry-after-turn");
    await Promise.all([dispatch.started, firstLabelFailed.promise]);
    dispatch.finish();
    await titlePersisted.promise;
    expect(loadSessionEntry({ agentId: "main", sessionKey, storePath })).toMatchObject({
      displayName: "Generated Dashboard Title",
    });
    expect(retriedAfterTurn).toEqual([true]);
  } finally {
    stopTitleObserver();
    const released = captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey],
    });
    dispatch.finish();
    await released;
    ws.close();
  }
});

const mentionCreationOwners = [
  ["main", "per-sender"],
  ["ops", "global"],
] as const;

test.each(mentionCreationOwners)(
  "sessions.create commits its selected first-message mentions to the recipient Inbox for %s under %s scope",
  (agentId, scope) =>
    withFixedOwnerSessionStore(createSessionStoreDir, scope, async ({ storePath }) => {
      const alice = ensureProfileForEmail("alice@create-mentions.example.test");
      const bob = ensureProfileForEmail("bob@create-mentions.example.test");
      const sender = { ...identifiedClient(alice.id, "Alice"), connId: "alice-create" };
      const recipient = { ...identifiedClient(bob.id, "Bob"), connId: "bob-create" };
      const inbox = createMentionInbox({
        scheduler: createTestGatewayScheduler(),
        gatewayInstanceId: "first-message-mentions",
        getRuntimeConfig,
        getClients: () => [sender, recipient],
        broadcastToConnIds: vi.fn(),
      });
      const context = {
        mentionInbox: inbox,
        getClientConnIds: (filter?: (client: GatewayClient) => boolean) =>
          new Set(
            [sender, recipient]
              .filter((client) => !filter || filter(client))
              .map(({ connId }) => connId),
          ),
      };
      let key: string | undefined;
      try {
        const created = await directSessionReq<{
          key: string;
          sessionId: string;
          runStarted: boolean;
        }>(
          "sessions.create",
          {
            agentId,
            message: "@Bob review this: API_TOKEN = computeToken()",
            mentions: [{ profileId: bob.id, start: 0, end: 4 }],
          },
          { client: sender, context, isWebchatConnect: () => true },
        );
        expect(created.ok, JSON.stringify(created.error)).toBe(true);
        expect(created.payload?.runStarted).toBe(true);
        key = created.payload?.key;
        expect(key).toMatch(new RegExp(`^agent:${agentId}:dashboard:`));
        await inbox.listAsync(recipient, (result) => {
          expect(result).toMatchObject({
            ok: true,
            value: {
              items: [
                {
                  senderProfileId: alice.id,
                  sessionKey: key,
                  agentId,
                  excerpt: "@Bob review this: API_TOKEN = computeToken()",
                },
              ],
            },
          });
        });
        await inbox.listAsync(sender, (result) => {
          expect(result).toMatchObject({ ok: true, value: { items: [] } });
        });
      } finally {
        await waitForCreatedSessionRun(context, storePath, key);
        await inbox.dispose();
      }
    }),
);

test("sessions.create rejects stale mention spans before creating a selected-agent global session", () =>
  withFixedOwnerSessionStore(createSessionStoreDir, "global", async () => {
    const sender = identifiedClient(
      ensureProfileForEmail("alice@invalid-mentions.example.test").id,
    );
    const created = await directSessionReq(
      "sessions.create",
      {
        agentId: "ops",
        message: "token was removed",
        mentions: [{ profileId: "bob", start: 0, end: 4 }],
      },
      { client: sender },
    );
    expect(created).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Select the people again") },
    });
    const listed = await directSessionReq<{ sessions: unknown[] }>("sessions.list", {});
    expect(listed.payload?.sessions).toEqual([]);
  }));

test.each(["generated key", "junction"])(
  "publishes a selected-agent session before socket reads: %s",
  async (mode) =>
    withFixedOwnerSessionStore(createSessionStoreDir, "global", async ({ storePath }) => {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "global", storePath },
        { sessionId: "fixed-global-owner", updatedAt: 1 },
      );
      if (mode === "junction") {
        const dir = path.dirname(storePath);
        const alias = `${dir}-alias`;
        await fs.symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
        testState.sessionStorePath = path.join(alias, path.basename(storePath));
        const config = await getGatewayConfigModule();
        config.clearRuntimeConfigSnapshot();
      }
      const requestedKey =
        mode === "generated key" ? undefined : "agent:ops:dashboard:publication-owner";
      const repository =
        mode === "generated key"
          ? { url: "https://github.com/example/repository.git", ref: "main" }
          : undefined;
      const { ws } = await openClient();
      try {
        const warm = await rpcReq<SessionsListResult>(ws, "sessions.list", { agentId: "ops" });
        expect(warm.ok, JSON.stringify(warm)).toBe(true);
        const created = await rpcReq<CreatedSessionPayload>(ws, "sessions.create", {
          agentId: "ops",
          key: requestedKey,
          label: "Publication owner",
          ...(repository ? { repository } : {}),
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const key = requireNonEmptyString(created.payload?.key, "created session key");
        const sessionId = requireNonEmptyString(created.payload?.sessionId, "created session id");
        expect(key).toMatch(/^agent:ops:dashboard:/);
        if (requestedKey) {
          expect(key).toBe(requestedKey);
        }
        const workspaceId = repository
          ? requireNonEmptyString(
              created.payload?.entry?.repositoryWorkspaceId,
              "repository workspace",
            )
          : undefined;
        expect(loadSessionEntry({ agentId: "ops", sessionKey: key, storePath })).toMatchObject({
          sessionId,
          ...(repository ? { repositoryWorkspaceId: workspaceId } : {}),
        });
        expect(
          loadSessionEntry({ agentId: "main", sessionKey: "global", storePath })?.sessionId,
        ).toBe("fixed-global-owner");
        const expected = {
          key,
          sessionId,
          label: "Publication owner",
          ...(repository
            ? {
                repositoryWorkspaceId: workspaceId,
                repository: { ...repository, branch: `openclaw/${workspaceId}` },
              }
            : {}),
        };
        const listed = await rpcReq<SessionsListResult>(ws, "sessions.list", {
          agentId: "ops",
          limit: 100,
        });
        expect(listed.ok, JSON.stringify(listed)).toBe(true);
        expect(listed.payload?.sessions.find((row) => row.key === key)).toMatchObject(expected);
        const described = await rpcReq<{ session: GatewaySessionRow | null }>(
          ws,
          "sessions.describe",
          { agentId: "ops", key },
        );
        expect(described.ok, JSON.stringify(described)).toBe(true);
        expect(described.payload?.session).toMatchObject(expected);
      } finally {
        await closeGatewayTestWebSocket(ws);
      }
    }),
);

test("sessions.create applies configured fixed-store ownership to bare keys", async () => {
  const { storePath } = await createSessionStoreDir();
  const broadcastToConnIds = vi.fn();
  testState.agentsConfig = {
    ownership: "explicit",
    entries: { ops: {}, research: {} },
  };
  testState.agentConfig = { sessionStore: { agentId: "ops" } };
  const { clearRuntimeConfigSnapshot } = await getGatewayConfigModule();
  clearRuntimeConfigSnapshot();
  try {
    const created = await directSessionReq<{ key?: string; sessionId?: string }>(
      "sessions.create",
      { key: "global" },
      {
        context: {
          broadcastToConnIds,
          getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
        },
      },
    );

    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(created.payload?.key).toBe("global");
    expect(loadSessionEntry({ agentId: "ops", sessionKey: "global", storePath })?.sessionId).toBe(
      created.payload?.sessionId,
    );
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({ sessionKey: "global", agentId: "ops", reason: "create" }),
      new Set(["conn-1"]),
      {
        dropIfSlow: true,
        agentId: "ops",
        sessionKeys: ["global"],
        sessionEventSubscriptionKeys: ["agent:ops:global", "global"],
        prepareSessionProjection: expect.any(Function),
      },
    );

    const conflict = await directSessionReq("sessions.create", {
      key: "global",
      agentId: "research",
    });
    expect(conflict).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: 'agent "research" does not match session key agent "ops"',
      },
    });
  } finally {
    testState.agentsConfig = undefined;
    testState.agentConfig = {};
  }
});

test("sessions.create loads selected global parent from the requested agent store", async () => {
  const f = await selectedGlobalFixture();
  try {
    await f.seed("main", "sess-main-parent", {
      providerOverride: "codex",
      modelOverride: "main-model",
    });
    await f.seed("work", "sess-work-parent", {
      providerOverride: "openai",
      modelOverride: "work-model",
      thinkingLevel: "high",
    });

    const created = await directSessionReq<CreatedSessionPayload>("sessions.create", {
      agentId: "work",
      parentSessionKey: "global",
      emitCommandHooks: true,
    });

    expect(created.ok).toBe(true);
    expect(created.payload?.key).toMatch(/^agent:work:dashboard:/);
    expect(created.payload?.entry).toMatchObject({
      parentSessionKey: "global",
      providerOverride: "openai",
      modelOverride: "work-model",
      thinkingLevel: "high",
    });

    const commandNewEvent = sessionHookMocks.triggerInternalHook.mock.calls
      .map(([event]) => event)
      .find(
        (event) =>
          event !== null &&
          typeof event === "object" &&
          "type" in event &&
          event.type === "command" &&
          "action" in event &&
          event.action === "new",
      );
    expect(commandNewEvent).toMatchObject({
      context: { sessionEntry: { sessionId: "sess-work-parent" } },
    });
    expect(sessionLifecycleHookMocks.runSessionEnd.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "sess-work-parent",
      sessionKey: "global",
    });
  } finally {
    resetSelectedStore();
  }
});

test("sessions.get reads selected global messages from the requested agent store", async () => {
  const f = await selectedGlobalFixture();
  try {
    await f.seed("main", "sess-main-global");
    await f.seed("work", "sess-work-global");
    await f.transcript("main", "sess-main-global", "main global");
    await f.transcript("work", "sess-work-global", "work global");

    const cfg = {
      agents: { entries: { main: {}, work: {} } },
      session: { scope: "global", store: f.storeTemplate },
    };
    const result = await directSessionReq<{ messages?: unknown[] }>(
      "sessions.get",
      {
        key: "global",
        agentId: "work",
      },
      {
        context: {
          getRuntimeConfig: () => cfg,
        },
      },
    );

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const renderedMessages = JSON.stringify(result.payload?.messages ?? []);
    expect(renderedMessages).toContain("work global");
    expect(renderedMessages).not.toContain("main global");
  } finally {
    resetSelectedStore();
  }
});

test("sessions.create checks selected global initialization in the requested agent store", async () => {
  const f = await selectedGlobalFixture();
  const broadcastToConnIds = vi.fn();
  try {
    await f.seed("main", "sess-main-initializing", { initializationPending: true });

    const created = await directSessionReq<CreatedSessionPayload>(
      "sessions.create",
      { key: "global", agentId: "work" },
      {
        context: {
          broadcastToConnIds,
          getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
        },
      },
    );

    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(created.payload).toMatchObject({ key: "global" });
    expect(created.payload?.entry).not.toHaveProperty("sessionFile");
    expect(f.read("work")).toMatchObject({ sessionId: created.payload?.sessionId });
    expect(f.read("main")).toMatchObject({
      sessionId: "sess-main-initializing",
      initializationPending: true,
    });
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({ sessionKey: "global", agentId: "work", reason: "create" }),
      new Set(["conn-1"]),
      {
        dropIfSlow: true,
        agentId: "work",
        sessionKeys: ["global"],
        sessionEventSubscriptionKeys: ["agent:work:global"],
        prepareSessionProjection: expect.any(Function),
      },
    );

    await f.seed("work", "sess-work-initializing", { initializationPending: true });
    expect(
      resolveSessionEntryAccessTarget({
        cfg: getRuntimeConfig(),
        sessionKey: "global",
        agentId: "work",
      }).entry,
    ).toMatchObject({ sessionId: "sess-work-initializing", initializationPending: true });
    const blocked = await directSessionReq("sessions.create", { key: "global", agentId: "work" });
    expect(blocked).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Session global is still initializing; retry creation later.",
      },
    });
  } finally {
    resetSelectedStore();
  }
});

test("sessions.create sends selected global initial tasks to the requested agent", async () => {
  const { mainStorePath, workStorePath } = await createSelectedGlobalSessionStore();
  onTestFinished(async () =>
    resetConfiguredGlobalAgentSessionStore({
      ...(await getGatewayConfigModule()),
      configPath: requireNonEmptyString(process.env.OPENCLAW_CONFIG_PATH, "config path"),
    }),
  );
  const { ws } = await openClient();

  const created = await rpcReq<CreatedSessionPayload>(ws, "sessions.create", {
    key: "global",
    agentId: "work",
    task: "hello selected global",
  });

  expect(created.ok, JSON.stringify(created)).toBe(true);
  expect(created.payload?.key).toBe("global");
  expect(created.payload?.runStarted, JSON.stringify(created)).toBe(true);
  const runId = requireNonEmptyString(created.payload?.runId, "selected global run id");
  const wait = await rpcReq(ws, "agent.wait", { runId, timeoutMs: 1_000 });
  expect(wait.ok).toBe(true);
  const workEntry = loadSessionEntry({
    agentId: "work",
    sessionKey: "global",
    storePath: workStorePath,
  });
  const workSessionId = requireNonEmptyString(workEntry?.sessionId, "selected global session id");
  await expect(
    loadTranscriptEvents({
      agentId: "work",
      sessionId: workSessionId,
      sessionKey: "global",
      storePath: workStorePath,
    }),
  ).resolves.toContainEqual(
    expect.objectContaining({
      message: expect.objectContaining({ content: "hello selected global" }),
      type: "message",
    }),
  );
  expect(
    loadSessionEntry({ agentId: "main", sessionKey: "global", storePath: mainStorePath }),
  ).toBeUndefined();
  resetSelectedStore();
  ws.close();
});

test.each<
  [
    name: string,
    explicit: boolean,
    defaultAgent: boolean,
    agentId: string | undefined,
    key: string | undefined,
    expectedAgent: string,
    fork: boolean,
  ]
>([
  ["legacy explicit target", false, false, "main", undefined, "main", true],
  ["legacy ambient target", false, false, undefined, undefined, "main", true],
  ["explicit fleet without default", true, false, undefined, undefined, "work", false],
  ["explicit fleet with another default", true, true, undefined, undefined, "work", false],
  ["explicit cross-agent target", true, false, "main", undefined, "main", true],
  ["explicit child key", true, false, undefined, "agent:main:dashboard:child-target", "main", true],
])(
  "sessions.create resolves an agent-qualified parent from its own store: %s",
  async (_name, explicit, defaultAgent, agentId, key, expectedAgent, fork) => {
    const { dir } = await createSessionStoreDir();
    const storeTemplate = path.join(dir, "{agentId}", "sessions.json");
    const mainStorePath = storeTemplate.replace("{agentId}", "main");
    const workStorePath = storeTemplate.replace("{agentId}", "work");
    const workDir = path.dirname(workStorePath);
    testState.sessionStorePath = storeTemplate;
    testState.sessionConfig = { scope: "per-sender" };
    testState.agentsConfig = {
      ownership: explicit ? "explicit" : undefined,
      entries: { main: explicit ? {} : { default: true }, work: {} },
    };
    testState.agentConfig = defaultAgent ? { systemAgent: { agentId: "main" } } : undefined;
    const { ws } = await openClient();
    try {
      await fs.mkdir(workDir, { recursive: true });
      const parent = await createCompactedSessionFixture(workDir);
      await writeSessionStore({
        storePath: workStorePath,
        agentId: "work",
        entries: {
          main: sessionStoreEntry(parent.sessionId, { sessionFile: parent.sessionFile }),
        },
      });
      await seedSessionTranscript({
        agentId: "work",
        sessionId: parent.sessionId,
        sessionKey: "agent:work:main",
        storePath: workStorePath,
        messages: [
          { role: "user", content: "before compaction" },
          { role: "assistant", content: [{ type: "text", text: "working on it" }] },
        ],
      });

      const created = await rpcReq<CreatedSessionPayload>(ws, "sessions.create", {
        ...(agentId ? { agentId } : {}),
        ...(key ? { key } : {}),
        parentSessionKey: "agent:work:main",
        ...(fork ? { fork: true } : {}),
      });
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      expect(created.payload?.key).toMatch(new RegExp(`^agent:${expectedAgent}:dashboard:`));
      if (key) {
        expect(created.payload?.key).toBe(key);
      }
      const childKey = requireNonEmptyString(created.payload?.key, "created child key");
      const described = await rpcReq<{ session: { key: string; agentId: string } }>(
        ws,
        "sessions.describe",
        { key: childKey },
      );
      expect(described.ok, JSON.stringify(described.error)).toBe(true);
      expect(described.payload?.session).toMatchObject({ key: childKey, agentId: expectedAgent });
      expect(
        loadSessionEntry({
          agentId: expectedAgent,
          sessionKey: childKey,
          storePath: expectedAgent === "work" ? workStorePath : mainStorePath,
        }),
      ).toMatchObject({ sessionId: created.payload?.sessionId });
      expect(
        loadSessionEntry({
          agentId: expectedAgent === "work" ? "main" : "work",
          sessionKey: childKey,
          storePath: expectedAgent === "work" ? mainStorePath : workStorePath,
        }),
      ).toBeUndefined();
      expect(created.payload?.entry?.parentSessionKey).toBe("agent:work:main");
      expect(created.payload?.entry).not.toHaveProperty("sessionFile");
      if (!fork) {
        expect(created.payload?.entry).not.toHaveProperty("forkSource");
        expect(created.payload?.entry).not.toHaveProperty("forkedFromParent");
        return;
      }
      expect(created.payload?.entry?.forkSource).toEqual({
        sessionKey: "agent:work:main",
        sessionId: parent.sessionId,
      });
      expect(created.payload?.entry?.forkedFromParent).toBe(true);
      await expect(
        loadTranscriptEvents({
          sessionId: requireNonEmptyString(
            created.payload?.sessionId,
            "agent-qualified forked session id",
          ),
          sessionKey: created.payload?.key ?? "",
          agentId: expectedAgent,
          storePath: expectedAgent === "work" ? workStorePath : mainStorePath,
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: "before compaction" }),
            type: "message",
          }),
        ]),
      );
    } finally {
      await closeGatewayTestWebSocket(ws);
      testState.agentConfig = undefined;
      resetSelectedStore();
    }
  },
);

test.each([
  { role: "administrator", scopes: ["operator.admin"] },
  { role: "operator", scopes: ["operator.write", "operator.read"] },
])(
  "sessions.create retains its first message across unrelated agent changes for $role",
  async ({ scopes }) => {
    const { storePath } = await createSessionStoreDir();
    testState.agentsConfig = { ownership: "explicit", entries: { main: {}, other: {} } };
    testState.agentConfig = { systemAgent: { agentId: "main" }, sessionStore: { agentId: "main" } };
    const { ws } = await openClient({ scopes });
    const config = await getGatewayConfigModule();
    const originalConfig = config.getRuntimeConfig();
    const prepareSession = chatSession.prepareChatSendSession;
    const prepare = vi.spyOn(chatSession, "prepareChatSendSession");
    dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
    try {
      for (const change of ["add", "remove"] as const) {
        const key = `agent:main:dashboard:initial-reload-${change}`;
        const message = `Keep this initial message across unrelated agent ${change}.`;
        const initial = createDeferred();
        const resume = createDeferred();
        const dispatched = createDeferred();
        prepare.mockImplementationOnce(async (options) => {
          const session = await prepareSession(options);
          initial.resolve();
          await resume.promise;
          return session;
        });
        dispatchInboundMessageMock.mockImplementationOnce(async ({ replyOptions }) => {
          await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
          dispatched.resolve();
          return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
        });
        const request = rpcReq<{ key: string; runStarted: boolean }>(ws, "sessions.create", {
          agentId: "main",
          key,
          message,
        });
        try {
          await awaitGateBeforeSettlement(
            initial.promise,
            request.then((response) => {
              throw new Error(`creation skipped its initial turn: ${JSON.stringify(response)}`);
            }),
            "creation skipped its initial turn",
          );
          const current = config.getRuntimeConfig();
          const entries = { ...current.agents?.entries };
          if (change === "add") {
            entries.unrelated = {};
          } else {
            delete entries.unrelated;
          }
          config.setRuntimeConfigSnapshot({ ...current, agents: { ...current.agents, entries } });
          resume.resolve();
          const created = await request;
          expect(created, JSON.stringify(created)).toMatchObject({
            ok: true,
            payload: { key, runStarted: true },
          });
          await dispatched.promise;
          const history = await rpcReq<{ messages: Array<{ role: string; content: unknown }> }>(
            ws,
            "chat.history",
            { sessionKey: key },
          );
          expect(history.ok, JSON.stringify(history)).toBe(true);
          expect(
            JSON.stringify(history.payload?.messages.find((item) => item.role === "user")),
          ).toContain(message);
        } finally {
          resume.resolve();
          await request;
          await captureSessionControllerSettlement({ scope: storePath, identities: [key] });
        }
      }
    } finally {
      prepare.mockRestore();
      config.setRuntimeConfigSnapshot(originalConfig);
      ws.terminate();
    }
  },
);
