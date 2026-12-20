import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  derivePersistedSessionLifecyclePatch,
  projectSessionLifecyclePatch,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { bindBackgroundTurn, hasBackgroundTurnOwner } from "./session-background-turn.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "./session-row-presentation.js";
import { createTestProjection } from "./session-row-projection.read-fixture.test-support.js";

it("follows only a recovery of the interrupted background request", () => {
  const entry = {
    sessionId: "source",
    updatedAt: 10,
    lifecycleRunId: "work",
    $backgroundTurn: {
      runId: "queued",
      executionRunId: "work",
      sourceId: "source",
      key: "copy",
      sessionId: "next",
      request: "Travel guide",
      afterEntryId: "previous",
    },
  };
  const patch = derivePersistedSessionLifecyclePatch({
    entry,
    currentLifecycleGeneration: "recovery",
    event: { runId: "work", ts: 40, data: { phase: "end", aborted: true, stopReason: "restart" } },
  });
  expect(patch.$backgroundTurn?.status).toBe("interrupted");
  const interrupted = { ...entry, ...patch };
  expect(hasBackgroundTurnOwner(interrupted)).toBe(true);
  const start = (restartSourceRunId?: string) =>
    projectSessionLifecyclePatch(interrupted, {
      canonicalKey: "agent:main:dashboard:source",
      currentLifecycleGeneration: "recovery",
      exactCronRun: false,
      restartSourceRunId,
      event: { runId: "resumed", ts: 50, data: { phase: "start" } },
    });
  expect(start().patch?.$backgroundTurn).toBeUndefined();
  expect(start("other").patch?.$backgroundTurn).toBeUndefined();
  for (const id of ["queued", "work"]) {
    const resumed = start(id);
    expect(resumed.effects?.backgroundChatKey).toBe("copy");
    expect(resumed.patch?.$backgroundTurn).toMatchObject({
      runId: "resumed",
      request: "Travel guide",
      afterEntryId: "previous",
      status: undefined,
    });
    const completed = derivePersistedSessionLifecyclePatch({
      entry: { ...interrupted, ...resumed.patch },
      currentLifecycleGeneration: "recovery",
      event: { runId: "resumed", ts: 60, data: { phase: "end" } },
    });
    expect(completed.$backgroundTurn?.status).toBe("done");
  }
});

it.each([false, true])(
  "keeps the incoming and outgoing requests distinct in a nested copy (archived %s)",
  async (archived) => {
    await withOpenClawTestState({}, async (state) => {
      const storePath = path.join(state.sessionsDir(), "sessions.json");
      const cfg = { session: { store: storePath } };
      const first = "agent:main:dashboard:first";
      const middle = "agent:main:dashboard:middle";
      const next = "agent:main:dashboard:next";
      const scope = { agentId: "main", storePath };
      await upsertSessionEntryCore(
        { ...scope, sessionKey: first },
        {
          sessionId: "a",
          updatedAt: 1,
          displayName: archived ? "Kyoto itinerary" : undefined,
          $backgroundTurn: {
            runId: "incoming",
            sourceId: "a",
            key: middle,
            sessionId: "b",
            request: "Plan two days in Kyoto.",
          },
        },
      );
      await upsertSessionEntryCore(
        { ...scope, sessionKey: middle },
        {
          sessionId: "b",
          updatedAt: 2,
          parentSessionKey: first,
          sidebarRoot: true,
          forkSource: { sessionKey: first, sessionId: "a" },
          $backgroundTurn: {
            runId: "outgoing",
            sourceId: "b",
            key: next,
            sessionId: "c",
            request: "Count the boxes",
          },
        },
      );
      await upsertSessionEntryCore(
        { ...scope, sessionKey: next },
        {
          sessionId: "c",
          updatedAt: 3,
          ...(archived ? { archivedAt: 4 } : {}),
          parentSessionKey: middle,
          forkSource: { sessionKey: middle, sessionId: "b" },
        },
      );
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      const view = prepareProjectedSessionPresentation(projection);
      expect(view.snapshot({ key: first, agentId: "main" }).row?.backgroundChatKey).toBe(
        archived ? middle : next,
      );
      const query = { key: next, agentId: "main" };
      const copy = await withReadySessionRows(
        projection,
        () => [query],
        () => view.snapshot(query),
      );
      expect(copy.row?.backgroundRequest).toBe("Count the boxes");
      if (archived) {
        expect(copy.row?.displayName).toBe("Kyoto itinerary");
      } else {
        expect(copy.row?.derivedTitle).toBe("Plan two days in Kyoto.");
      }
      expect(view.snapshot({ key: middle, agentId: "main" }).row).toMatchObject({
        parentSessionKey: first,
        sidebarRoot: true,
        movedRunId: "incoming",
        backgroundRunId: "outgoing",
      });
    });
  },
);

it("refreshes only the matching background task without copying its answer into the linked chat", async () => {
  await withOpenClawTestState({}, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg = { session: { store: storePath } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:dashboard:source";
    const key = "agent:main:dashboard:destination";
    const runId = "alpine";
    const previousBackgroundKey = "agent:main:dashboard:deleted";
    const source = {
      sessionId: "original",
      updatedAt: 1,
      lifecycleRunId: runId,
      $backgroundTurn: {
        key: previousBackgroundKey,
        sessionId: "deleted",
        sourceId: "original",
        runId: "earlier",
        status: "done" as const,
      },
    };
    const entry = {
      sessionId: "copy",
      initializationPending: true as const,
      parentSessionKey: sessionKey,
      updatedAt: 2,
      forkSource: { sessionKey, sessionId: source.sessionId },
    };
    const origin = { agentId, storePath, sessionKey, sessionId: source.sessionId };
    const copy = { ...origin, sessionKey: key, sessionId: entry.sessionId };
    await upsertSessionEntryCore(origin, source);
    using stale = await createTestProjection({ cfg, modelCatalog: [] });
    await stale.ensureMaterialized();
    expect(
      prepareProjectedSessionPresentation(stale).snapshot({ key: sessionKey, agentId }).row
        ?.backgroundRunId,
    ).toBeUndefined();
    await upsertSessionEntryCore(copy, entry);
    const pending = loadSessionEntry({ ...copy, readConsistency: "latest" });
    expect.assert(pending);
    registerAgentRunContext(runId, {
      sessionKey,
      sessionId: source.sessionId,
      projectSessionActive: true,
      isControlUiVisible: true,
    });
    onTestFinished(() => clearAgentRunContext(runId));
    await persistSessionTranscriptTurn(origin, {
      runId,
      messages: [
        {
          message: {
            role: "user",
            content: "Check Alpine. How many minutes are in a day?",
            idempotencyKey: runId + ":user",
          },
        },
      ],
      updateMode: "inline",
      touchSessionEntry: false,
    });
    const move = () =>
      bindBackgroundTurn({
        cfg,
        turn: { runId, sessionKey },
        copy: {
          agentId,
          storePath,
          key,
          entry,
          isNew: true,
          backgroundAfterEntryId: "previous",
          previousBackgroundKey,
        },
        pending,
        assertCurrent: () => {},
      });
    await move();
    expect(
      loadSessionEntry({ ...copy, readConsistency: "latest" })?.initializationPending,
    ).toBeUndefined();
    await expect(move()).rejects.toThrow("changed");
    await persistSessionTranscriptTurn(copy, {
      runId: "next",
      messages: [{ message: { role: "user", content: "What is six times seven?" } }],
      updateMode: "inline",
      touchSessionEntry: false,
    });
    const before = await loadTranscriptEvents(copy);
    const changed = vi.fn();
    onTestFinished(
      onSessionLifecycleEvent((event) => {
        if (event.sessionKey === key) {
          changed(event);
        }
      }),
    );
    const data = {
      phase: "end",
      endedAt: 200,
      terminalReply: { disposition: "visible", text: "1440" },
    };
    const settle = (id: string) =>
      persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId,
        event: { ts: 200, sessionId: source.sessionId, runId: id, data },
      });
    await settle("unrelated");
    expect(changed).not.toHaveBeenCalled();
    await settle(runId);
    await settle(runId);
    expect(await loadTranscriptEvents(copy)).toEqual(before);
    expect(changed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionKey: key, agentId, reason: "updated" }),
    );
    await persistGatewaySessionLifecycleEvent({
      sessionKey,
      agentId,
      event: {
        runId: "later",
        sessionId: source.sessionId,
        ts: 250,
        data: { phase: "start", startedAt: 250 },
      },
    });
    const current = loadSessionEntry({ ...origin, readConsistency: "latest" });
    expect(current?.$backgroundTurn).toMatchObject({
      runId,
      status: "done",
      afterEntryId: "previous",
    });
    expect.assert(current);
    await upsertSessionEntryCore(origin, { ...current, displayName: "Alpine inventory" });
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const view = prepareProjectedSessionPresentation(projection);
    const task = view.snapshot({ key, agentId }).row;
    expect(task).toMatchObject({
      displayName: "Alpine inventory",
      backgroundAfterEntryId: "previous",
      backgroundRequest: "Check Alpine.",
      backgroundStatus: "done",
    });
    expect(task?.movedRunId).toBeUndefined();
    expect(view.snapshot({ key: sessionKey, agentId }).row?.backgroundRunId).toBe(runId);
  });
});

it("finishes a moved request when a second command wakes the turn waiting for it", async () => {
  await withOpenClawTestState({}, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    setRuntimeConfigSnapshot({ session: { store: storePath } });
    const sessionKey = "agent:main:dashboard:warehouse";
    const origin = { agentId: "main", sessionKey, storePath };
    const sessionId = "inventory";
    await upsertSessionEntryCore(origin, {
      sessionId,
      updatedAt: 1,
      $backgroundTurn: {
        runId: "waiting-again",
        sourceId: sessionId,
        key: "copy",
        sessionId: "next",
      },
    });
    const runId = "counted";
    registerAgentRunContext(runId, {
      sessionKey,
      sessionId,
      execSourceRunId: "launch",
      execWaiterRunId: "waiting-again",
    });
    onTestFinished(() => clearAgentRunContext(runId));
    for (const phase of ["start", "end"]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId: origin.agentId,
        event: { ts: phase === "start" ? 20 : 30, sessionId, runId, data: { phase } },
      });
    }
    expect(
      loadSessionEntry({ ...origin, readConsistency: "latest" })?.$backgroundTurn,
    ).toMatchObject({
      runId,
      status: "done",
    });
  });
});
