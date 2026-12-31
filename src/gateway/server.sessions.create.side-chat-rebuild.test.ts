import { expect, onTestFinished, test, vi } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  resolveSessionTranscriptDatabasePath,
} from "../config/sessions/session-accessor.js";
import * as reconcile from "../config/sessions/session-transcript-reconcile.js";
import { startAgentWorkAdmissionInterruption } from "../sessions/session-controller.lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  setupSessionCreateTestHarness,
  requireNonEmptyString,
} from "./server.sessions.create.test-support.js";
import { rpcReq, testState, writeSessionStore } from "./test-helpers.js";
import { seedSessionTranscript, sessionStoreEntry } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

async function holdParentRebuild(parentOverrides: Parameters<typeof sessionStoreEntry>[1] = {}) {
  const { storePath } = await createSessionStoreDir();
  const sessionId = "rebuilding-parent";
  const parentSessionKey = "agent:main:dashboard:rebuilding-parent";
  await writeSessionStore({
    entries: { [parentSessionKey]: sessionStoreEntry(sessionId, parentOverrides) },
  });
  await seedSessionTranscript({
    storePath,
    sessionId,
    sessionKey: parentSessionKey,
    messages: [{ role: "user", content: "Plan a launch" }],
  });
  const parent = await SessionManager.openAsync({
    agentId: "main",
    storePath,
    sessionId,
    sessionKey: parentSessionKey,
  });
  const kept = await parent.appendMessageAsync({
    role: "user",
    content: "Pick a venue",
    timestamp: 2,
  });
  await parent.appendCompactionAsync("Launch planned", requireNonEmptyString(kept, "kept"), 100);
  const database = {
    agentId: "main",
    path: resolveSessionTranscriptDatabasePath({
      agentId: "main",
      storePath,
      sessionId,
      sessionKey: parentSessionKey,
    }),
  };
  const markRebuild = () =>
    openOpenClawAgentDatabase(database)
      .db.prepare(
        "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
      )
      .run(sessionId);
  markRebuild();
  let afterRebuild: (() => Promise<void>) | undefined;
  const waiting = Promise.withResolvers<void>();
  const rebuilt = Promise.withResolvers<void>();
  const waitForProjection = reconcile.waitForPreparedSessionTranscriptProjection;
  const wait = vi
    .spyOn(reconcile, "waitForPreparedSessionTranscriptProjection")
    .mockImplementation(async (id, options, signal) => {
      waiting.resolve();
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("index wait cancelled", { cause: signal.reason })),
          { once: true },
        );
        void rebuilt.promise.then(resolve);
      });
      await waitForProjection(id, options, signal);
      const rebuildAgain = afterRebuild;
      afterRebuild = undefined;
      await rebuildAgain?.();
    });
  onTestFinished(() => {
    rebuilt.resolve();
    wait.mockRestore();
  });
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  return {
    storePath,
    parentSessionKey,
    ws,
    waiting,
    finishRebuild: () => rebuilt.resolve(),
    rebuildAgainAfterWait: () => {
      afterRebuild = async () => {
        await reconcile.waitForSessionTranscriptIndexReconcile(database);
        markRebuild();
      };
    },
  };
}

async function openSideChatWhileParentRebuilds() {
  const { storePath, parentSessionKey, ws, waiting, finishRebuild } = await holdParentRebuild();
  const side = rpcReq<{ key: string }>(ws, "sessions.create", {
    agentId: "main",
    parentSessionKey,
    surface: "side-chat",
    fork: true,
  });
  await waiting.promise;
  return { storePath, parentSessionKey, ws, side, finishRebuild };
}

test("a side chat waits for its parent's index rebuild without holding the parent", async () => {
  const { storePath, parentSessionKey, ws, side, finishRebuild } =
    await openSideChatWhileParentRebuilds();
  const normal = await rpcReq<{ key: string }>(
    ws,
    "sessions.create",
    { agentId: "main", parentSessionKey, fork: true },
    10_000,
  );
  expect(normal.ok, JSON.stringify(normal.error)).toBe(true);
  finishRebuild();
  const created = await side;
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  const key = requireNonEmptyString(created.payload?.key, "side fork");
  const history = JSON.stringify(
    await loadTranscriptEvents({
      storePath,
      sessionKey: key,
      sessionId: requireNonEmptyString(
        loadSessionEntry({ storePath, sessionKey: key })?.sessionId,
        "side session",
      ),
    }),
  );
  expect(history).toContain("Launch planned");
  expect(history).toContain("Pick a venue");
  expect(history).not.toContain("Plan a launch");
});

test("a side chat whose parent starts rebuilding after the wait fails fast and can retry", async () => {
  const { parentSessionKey, ws, finishRebuild, rebuildAgainAfterWait } = await holdParentRebuild();
  rebuildAgainAfterWait();
  finishRebuild();
  const request = { agentId: "main", parentSessionKey, surface: "side-chat", fork: true };
  const refused = await rpcReq(ws, "sessions.create", request, 10_000);
  expect(refused).toMatchObject({ ok: false, error: { code: "UNAVAILABLE", retryable: true } });
  const retried = await rpcReq<{ key: string }>(ws, "sessions.create", request, 30_000);
  expect(retried.ok, JSON.stringify(retried.error)).toBe(true);
});

test("a side chat whose parent is reset during the wait can retry", async () => {
  const { parentSessionKey, ws, side, finishRebuild } = await openSideChatWhileParentRebuilds();
  const reset = await rpcReq(
    ws,
    "sessions.reset",
    { key: parentSessionKey, reason: "new" },
    10_000,
  );
  expect(reset.ok, JSON.stringify(reset.error)).toBe(true);
  finishRebuild();
  expect(await side).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", message: expect.stringContaining("retry") },
  });
});

test("interrupting the agent's work stops a side chat waiting for its parent's rebuild", async () => {
  const { side } = await openSideChatWhileParentRebuilds();
  const interruption = startAgentWorkAdmissionInterruption({
    agentId: "main",
    reason: new Error("agent is being deleted"),
  });
  expect(await side).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", message: expect.stringContaining("agent is being deleted") },
  });
  await interruption.released;
});

test.each([
  { name: "a locked parent", parent: { modelSelectionLocked: true }, request: {} },
  { name: "an incognito request from a durable parent", parent: {}, request: { incognito: true } },
])("a side chat for $name is refused without waiting for the parent's rebuild", async (item) => {
  const { parentSessionKey, ws } = await holdParentRebuild(item.parent);
  const refused = await rpcReq(
    ws,
    "sessions.create",
    { agentId: "main", parentSessionKey, surface: "side-chat", fork: true, ...item.request },
    10_000,
  );
  expect(refused).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
});

test("a side chat from a Draft while Draft creation is off is refused without waiting", async () => {
  testState.sessionConfig = { sharing: { drafts: false } };
  const { parentSessionKey, ws } = await holdParentRebuild({ visibility: "draft" });
  const refused = await rpcReq(
    ws,
    "sessions.create",
    { agentId: "main", parentSessionKey, surface: "side-chat", fork: true },
    10_000,
  );
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "INVALID_REQUEST", details: { code: "SESSION_VISIBILITY_DISABLED" } },
  });
});
