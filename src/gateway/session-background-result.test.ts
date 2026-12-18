import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../config/sessions/session-accessor.sqlite-read.js";
import { derivePersistedSessionLifecyclePatch } from "../config/sessions/session-run-lifecycle-projection.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { bindBackgroundTurn, hasBackgroundTurnOwner } from "./session-background-turn.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { prepareProjectedSessionPresentation } from "./session-row-presentation.js";
import { createTestProjection } from "./session-row-projection.read-fixture.test-support.js";

it("retires the active request when restart recovery interrupts it", () => {
  const entry = {
    sessionId: "source",
    updatedAt: 10,
    lifecycleRunId: "work",
    $backgroundTurn: { runId: "work", sourceId: "source", key: "copy", sessionId: "next" },
  };
  const patch = derivePersistedSessionLifecyclePatch({
    entry,
    currentLifecycleGeneration: "recovery",
    event: { runId: "work", ts: 40, data: { phase: "end", aborted: true, stopReason: "restart" } },
  });
  expect(patch.$backgroundTurn?.status).toBe("interrupted");
  expect(patch.$backgroundTurn?.endedAt).toBe(40);
  expect(hasBackgroundTurnOwner({ ...entry, ...patch })).toBe(true);
});

it("keeps the incoming and outgoing requests distinct in a nested copy", async () => {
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
        $backgroundTurn: { runId: "incoming", sourceId: "a", key: middle, sessionId: "b" },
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
        $backgroundTurn: { runId: "outgoing", sourceId: "b", key: next, sessionId: "c" },
      },
    );
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const view = prepareProjectedSessionPresentation(projection);
    expect(view.snapshot({ key: middle, agentId: "main" }).row).toMatchObject({
      parentSessionKey: first,
      sidebarRoot: true,
      movedRunId: "incoming",
      backgroundRunId: "outgoing",
    });
  });
});

it("keeps the answer in the source and refreshes the linked chat only when its request ends", async () => {
  await withOpenClawTestState({}, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg = { session: { store: storePath } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:dashboard:source";
    const key = "agent:main:dashboard:destination";
    const runId = "alpine";
    const source = { sessionId: "original", updatedAt: 1, lifecycleRunId: runId };
    const entry = {
      sessionId: "copy",
      parentSessionKey: sessionKey,
      updatedAt: 2,
      forkSource: { sessionKey, sessionId: source.sessionId },
    };
    const origin = { agentId, storePath, sessionKey, sessionId: source.sessionId };
    const copy = { ...origin, sessionKey: key, sessionId: entry.sessionId };
    await upsertSessionEntryCore(origin, source);
    await upsertSessionEntryCore(copy, entry);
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
        copy: { agentId, storePath, key, entry, isNew: true, backgroundAfterEntryId: "previous" },
        assertCurrent: () => {},
      });
    await move();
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
    await persistSessionTranscriptTurn(origin, {
      runId,
      messages: [{ message: { role: "assistant", content: "1440", stopReason: "stop" } }],
      updateMode: "inline",
      touchSessionEntry: false,
    });
    await settle(runId);
    await settle(runId);
    expect(await loadTranscriptEvents(copy)).toEqual(before);
    expect((await loadTranscriptEvents(origin)).map(readTranscriptEventMessage)).toContainEqual(
      expect.objectContaining({ role: "assistant", content: "1440" }),
    );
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
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const view = prepareProjectedSessionPresentation(projection);
    const task = view.snapshot({ key, agentId }).row;
    expect(task).toMatchObject({
      backgroundAfterEntryId: "previous",
      backgroundRequest: "Check Alpine.",
      backgroundStatus: "done",
    });
    expect(task?.movedRunId).toBeUndefined();
    expect(view.snapshot({ key: sessionKey, agentId }).row?.backgroundRunId).toBe(runId);
  });
});
