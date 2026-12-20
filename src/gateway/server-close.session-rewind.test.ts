import "../test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type {
  SessionsForkResult,
  SessionsRewindResult,
} from "../../packages/gateway-protocol/src/index.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import {
  replaceSessionEntrySync,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { replaceTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { createSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import * as sessionController from "../sessions/session-controller.lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import * as agentExecution from "../state/openclaw-agent-execution.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import { makeClient } from "./server-broadcast.test-helpers.js";
import { readClosedDatabase, createTestGate } from "./server-close.lifecycle.test-support.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";
import { createGatewayCloseRace } from "./server-close.race.test-support.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import * as sessionObserverModel from "./session-observer-model.js";

type DatabaseExecution = ReturnType<typeof agentExecution.captureOpenClawAgentDatabaseExecution>;
type Kernel = Awaited<ReturnType<typeof createGatewayCloseRace>>["kernel"];
function createDispatch(
  kernel: Kernel,
  client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] }),
) {
  const options = {
    client,
    context: kernel.gatewayRequestContext,
    methodRegistry: kernel.getAttachedGatewayMethodRegistry(),
  };
  return <T>(method: string, params: unknown) =>
    dispatchGatewayRequestInProcess<T>(method, params, options);
}

const scope = {
  agentId: "main",
  sessionKey: "agent:main:dashboard:accepted-close-rewind",
  sessionId: "rewind-close-source",
};
async function seedTranscript(
  fixture: Awaited<ReturnType<typeof createGatewayMetadataCloseFixture>>,
) {
  replaceSessionEntrySync(scope, {
    sessionId: scope.sessionId,
    lifecycleRevision: "rewind-close-generation",
    updatedAt: 1,
  });
  const messages = [
    ["user-1", null, "user", "Retain this question."],
    ["assistant-1", "user-1", "assistant", "Retained answer."],
    ["user-2", "assistant-1", "user", "Edit this question."],
  ] as const;
  assert(
    replaceTranscriptEventsSync(scope, [
      createSessionTranscriptHeader({
        sessionId: scope.sessionId,
        cwd: fixture.state.workspaceDir,
      }),
      ...messages.map(([id, parentId, role, content]) => ({
        type: "message",
        id,
        parentId,
        message: { role, content },
      })),
    ]),
  );
  await waitForSessionTranscriptIndexReconcile({ agentId: scope.agentId });
  return openOpenClawAgentDatabase({ agentId: scope.agentId });
}

it("persists an accepted fork and queued rewind across the close prelude before retiring their database", async ({
  signal,
}) => {
  const race = await createGatewayCloseRace("gateway-session-rewind-close", signal);
  const { fixture, kernel } = race;
  const waitForGate = createTestGate(signal);
  const rewindQueued = createDeferred();
  let forking: Promise<SessionsForkResult> | undefined;
  let rewinding: Promise<SessionsRewindResult> | undefined;
  try {
    const database = await seedTranscript(fixture);
    const wrapExecution = <Execution extends DatabaseExecution>(owner: Execution): Execution => ({
      ...owner,
      get fileIdentity() {
        return owner.fileIdentity;
      },
      runExisting: (source, operation, options) =>
        owner.runExisting(
          source,
          (worker) =>
            operation({
              execute: async (command, commandOptions) => {
                if (
                  command.type === "session.messageCut.commit" ||
                  command.type === "database.domain.publish"
                ) {
                  await race.block();
                }
                return await worker.execute(command, commandOptions);
              },
            }),
          options,
        ),
    });
    const capture = agentExecution.captureOpenClawAgentDatabaseExecution;
    vi.spyOn(agentExecution, "captureOpenClawAgentDatabaseExecution").mockImplementation(
      (...args) => wrapExecution(capture(...args)),
    );
    const captureAsync = agentExecution.captureOpenClawAgentDatabaseExecutionAsync;
    vi.spyOn(agentExecution, "captureOpenClawAgentDatabaseExecutionAsync").mockImplementation(
      async (...args) => wrapExecution(await captureAsync(...args)),
    );
    const dispatch = createDispatch(kernel);
    const params = { sessionKey: scope.sessionKey, entryId: "user-2" };
    forking = dispatch<SessionsForkResult>("sessions.fork", params);
    await race.waitForEntry(forking, "Fork settled before its accepted persistence could be held");
    const mutate = sessionController.runSessionMutation;
    vi.spyOn(sessionController, "runSessionMutation").mockImplementation(
      <T>(mutationParams: Parameters<typeof mutate<T>>[0]): Promise<T> => {
        const pending = mutate(mutationParams);
        rewindQueued.resolve();
        return pending;
      },
    );
    rewinding = dispatch<SessionsRewindResult>("sessions.rewind", params);
    await waitForGate(
      rewindQueued.promise,
      rewinding,
      "Rewind settled before entering the lifecycle queue",
    );
    await race.close(undefined, undefined, { reason: "session rewind close regression" });
    expect([
      kernel.requestEntryLifetime.signal.aborted,
      kernel.scheduler.signal.aborted,
      race.closed,
      database.db.isOpen,
    ]).toEqual([true, false, false, true]);
    await expect(dispatch("sessions.rewind", params)).rejects.toThrow(
      "Gateway request entry is closed",
    );

    const [fork, result] = (await race.finish(Promise.all([forking, rewinding])))!;
    expect(fork).toMatchObject({
      editorText: "Edit this question.",
      sessionKey: expect.any(String),
    });
    expect(result).toEqual({ editorText: "Edit this question." });
    expect(kernel.scheduler.signal.aborted).toBe(true);
    expect(database.db.isOpen).toBe(false);
    using reopened = new DatabaseSync(database.path, { readOnly: true });
    const activeEvents = reopened.prepare(
      "SELECT identity.event_id FROM session_transcript_active_events active JOIN transcript_event_identities identity ON identity.session_id = active.session_id AND identity.seq = active.event_seq WHERE active.session_id = ? AND active.message_position IS NOT NULL ORDER BY active.message_position",
    );
    const retainedEvents = [{ event_id: "user-1" }, { event_id: "assistant-1" }];
    const row = reopened
      .prepare(
        "SELECT current_session_id AS session_id, json_extract(entry_json, '$.previousSessionId') AS previous_session_id FROM session_nodes WHERE session_key = ?",
      )
      .get(scope.sessionKey);
    const child = reopened
      .prepare("SELECT current_session_id AS session_id FROM session_nodes WHERE session_key = ?")
      .get(fork.sessionKey);
    assert(typeof child?.session_id === "string");
    expect(child.session_id).not.toBe(scope.sessionId);
    expect(child.session_id).not.toBe(row?.session_id);
    expect(activeEvents.all(child.session_id)).toEqual(retainedEvents);
    assert(typeof row?.session_id === "string");
    expect(row.session_id).toBe(scope.sessionId);
    expect(row.previous_session_id).toBeNull();
    expect(activeEvents.all(row.session_id)).toEqual(retainedEvents);
  } finally {
    race.onCleanup(async () => {
      await Promise.allSettled([forking, rewinding]);
      vi.restoreAllMocks();
    });
    await race.dispose();
  }
});

it("drains an accepted observer digest before closing its database", async ({ signal }) => {
  const race = await createGatewayCloseRace("gateway-session-observer-close", signal);
  const { fixture, kernel } = race;
  const disposalEntered = new AbortController();
  let handling: Promise<void> | undefined;
  let persisting: Promise<boolean | null> | undefined;
  let removeClient: (() => void) | undefined;
  try {
    const context = kernel.resolvePluginGatewayContext();
    assert(context, "Gateway context");
    const observer = context.sessionObserver;
    assert(observer, "Session observer");
    const sessionKey = "agent:main:observer-close";
    const sessionId = "observer-close-session";
    const runId = "observer-close-run";
    const headline = "Accepted before shutdown";
    await replaceSessionEntry(
      { agentId: "main", sessionKey },
      { sessionId, lifecycleRevision: "observer-close-generation", updatedAt: 1 },
    );
    const agent = openOpenClawAgentDatabase({ agentId: "main", env: fixture.state.env });
    const { client } = makeClient("observer-close-client", "operator", ["operator.read"]);
    kernel.clients.add(client);
    removeClient = () => void kernel.clients.delete(client);
    const subscription = context.subscribeSessionMessageEvents(client.connId, sessionKey, {
      provisional: true,
    });
    assert(subscription, "Observer subscription admitted for the active connection");
    subscription.commit();
    observer.setConnectionVisibility(client.connId, true);

    const persist = sessionObserverModel.defaultPersistDigest;
    let settledBeforeDatabaseClose = false;
    vi.spyOn(sessionObserverModel, "defaultPersistDigest").mockImplementation((params) => {
      if (params.sessionKey !== sessionKey) {
        return persist(params);
      }
      persisting = (async () => {
        await race.block();
        const result = await persist(params);
        settledBeforeDatabaseClose = agent.db.isOpen;
        return result;
      })();
      return persisting;
    });
    const event = {
      runId,
      sessionId,
      sessionKey,
      agentId: "main",
      seq: 1,
      ts: 1_000,
      stream: "item",
      data: { kind: "preamble", progressText: headline },
    };
    handling = observer.handleEventAsync(event);
    await race.waitForEntry(handling, "Observer skipped digest persistence");
    await withinTest(handling, signal);
    const dispose = observer.disposeAsync.bind(observer);
    vi.spyOn(observer, "disposeAsync").mockImplementation(() => {
      const pending = dispose();
      disposalEntered.abort();
      return pending;
    });
    await race.close(disposalEntered.signal, undefined, {
      reason: "session observer close regression",
    });
    expect([
      kernel.scheduler.signal.aborted,
      kernel.connectionWork.signal.aborted,
      race.closed,
      agent.db.isOpen,
    ]).toEqual([true, true, false, true]);
    await expect(
      observer.handleEventAsync({
        ...event,
        seq: 2,
        data: { kind: "preamble", progressText: "Refused after shutdown" },
      }),
    ).rejects.toThrow("Session observer is closed");

    const accepted = await race.finish(persisting);
    expect([accepted, settledBeforeDatabaseClose, agent.db.isOpen]).toEqual([true, true, false]);
    const [row] = readClosedDatabase(
      agent.path,
      "SELECT json_extract(entry_json, '$.observerDigest') AS digest FROM session_nodes WHERE session_key = ?",
      sessionKey,
    );
    expect(JSON.parse(String(row?.digest))).toMatchObject({ headline, runId, revision: 1 });
  } finally {
    race.onCleanup(async () => {
      await Promise.allSettled([handling, persisting]);
      vi.restoreAllMocks();
      removeClient?.();
    });
    await race.dispose();
  }
});
