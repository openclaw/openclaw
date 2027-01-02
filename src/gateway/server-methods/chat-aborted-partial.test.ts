import { rm, symlink } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import {
  CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE,
  FailoverError,
} from "../../agents/failover/error.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { installSessionToolResultGuard } from "../../agents/session-tool-result-guard.js";
import { persistAgentSessionMessage } from "../../agents/sessions/agent-session-transcript.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import { createSessionTurnHistory } from "../../config/sessions/session-turn-history.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { bindAgentAssistantSource } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { describeWatchdogStop } from "../../sessions/session-controller.watchdog-error.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import { fillSessionStoreQueue } from "../session-read-capacity.test-support.js";
import * as sessionWorker from "../session-utils-store-worker.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils.js";
import * as partial from "./chat-aborted-partial.js";
import { createAbortTestRunState } from "./chat.abort.test-helpers.js";

const diskFull = useSqliteWorkerFault([
  {
    name: "disk_full",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER disk_full BEFORE INSERT ON main.transcript_events
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
  },
]);

async function armStoppedRun(
  sessionsDir: string,
  completed: Promise<unknown>,
  store?: { original: string; current: () => string; capturePhysical: boolean },
  seed?: (chatRunState: ReturnType<typeof createAbortTestRunState>, runId: string) => void,
) {
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:abort-partial",
    sessionId: "abort-session",
    storePath: store?.original ?? path.join(sessionsDir, "sessions.json"),
  };
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const cfg = { agents: { entries: { main: {} } } };
  const getRuntimeConfig = () => (store ? { ...cfg, session: { store: store.current() } } : cfg);
  const loaded = store?.capturePhysical
    ? await loadGatewaySessionEntryReadOnlyInWorker({
        cfg: getRuntimeConfig(),
        key: scope.sessionKey,
        agentId: scope.agentId,
      })
    : undefined;
  const text = "Unvalidated partial";
  const runId = "rejected-partial";
  const registration = registerChatAbortController({
    target: captureSessionTarget({
      storeScope: loaded?.storePath ?? scope.storePath,
      physicalStorePath: loaded && expectDefined(loaded.readSource, "original physical store").path,
      sessionKey: scope.sessionKey,
      agentId: scope.agentId,
      incarnation: scope.sessionId,
    }),
    runId,
    ...scope,
    timeoutMs: 30_000,
  });
  const entry = expectDefined(registration.entry, "registered source");
  const warn = vi.fn();
  const broadcast = vi.fn();
  const before = await loadTranscriptEvents(scope);
  const chatRunState = createAbortTestRunState(seed ? [] : [[runId, { buffer: text }]]);
  seed?.(chatRunState, runId);
  const operation = new AbortController();
  partial.armAbortedPartialFallback({
    context: {
      chatRunState,
      trackExecution: trackAsyncWork,
      logGateway: { ...createSubsystemLogger("test/abort-partial"), warn },
      broadcast,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map(),
      getRuntimeConfig,
    },
    runId,
    entry,
    producer: { abortSignal: operation.signal, completed },
  });
  const stop = (cause: "rpc" | "subagent-kill" | "watchdog" = "rpc") =>
    cause === "watchdog"
      ? operation.abort(describeWatchdogStop([], undefined, undefined, false))
      : registration.controller.abort(createAgentRunDirectAbortError(cause));
  return { scope, text, runId, registration, entry, warn, broadcast, before, stop };
}

it.each(["rpc", "subagent-kill", "watchdog"] as const)(
  "saves a partial after %s without inheriting another session's transcript writer",
  (cause) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const producer = createDeferred<unknown>();
      const run = await armStoppedRun(state.sessionsDir(), producer.promise);
      const parent = {
        ...run.scope,
        sessionKey: "agent:main:parent",
        sessionId: "parent-session",
      };
      await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
      const beforeParent = await loadTranscriptEvents(parent);
      try {
        await using queue = cause === "rpc" ? fillSessionStoreQueue() : undefined;
        using reads = queue ? undefined : vi.spyOn(sessionStoreLane.pool, "run");
        await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: parent,
            assertCommitAllowed: () => {},
            withTranscriptWrite: trackAsyncWork,
          },
          async () => run.stop(cause),
        );
        producer.resolve(undefined);
        await expect(run.entry.adapter.abortedPartialSave).resolves.toBeUndefined();
        if (queue) {
          expect(queue.refusals).toHaveLength(0);
          expect(queue.pool.getSnapshot().pendingTasks).toBeGreaterThan(0);
          queue.release();
        } else {
          expect(reads).toHaveBeenCalled();
          expect(reads?.mock.calls.some(([, options]) => options.pointRead)).toBe(false);
        }
        const saved = (await loadTranscriptEvents(run.scope)).filter(
          (event) => (event as { type?: string }).type === "message",
        );
        expect(saved).toEqual([
          expect.objectContaining({
            message: expect.objectContaining({
              role: "assistant",
              openclawDisplayContent: [{ type: "text", text: run.text }],
              openclawAbort: { aborted: true, origin: "rpc", runId: run.runId },
            }),
          }),
        ]);
        expect(await loadTranscriptEvents(parent)).toEqual(beforeParent);
        expect(run.warn).not.toHaveBeenCalled();
      } finally {
        producer.resolve(undefined);
        await run.entry.adapter.abortedPartialSave;
        run.registration.cleanup();
      }
    }),
);

it.each([
  { name: "nothing when the turn had already finished", finished: true, saved: 0 },
  { name: "once when the message and its turn are both stopped", finished: false, saved: 1 },
])("saves $name", ({ finished, saved }) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      if (finished) {
        producer.resolve(undefined);
        await producer.promise;
      }
      run.stop("watchdog");
      run.stop("rpc");
      producer.resolve(undefined);
      await run.entry.adapter.abortedPartialSave;
      const events = await loadTranscriptEvents(run.scope);
      expect(events.filter((event) => JSON.stringify(event).includes(run.text))).toHaveLength(
        saved,
      );
    } finally {
      producer.resolve(undefined);
      await run.entry.adapter.abortedPartialSave;
      run.registration.cleanup();
    }
  }),
);

it.each([
  ["part of", ["Tail."], "Saved.\n\nTail.", [{ type: "text", text: "Tail." }]],
  ["all of", [], "Saved.", []],
  ["but did not publish", ["Tail."], "Saved.\n\nTail.", [{ type: "text", text: "Tail." }]],
] as const)(
  "saves a stopped run that already saved %s its text once for display, whole for the model",
  (name, tail, modelText, display) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const producer = createDeferred<unknown>();
      const run = await armStoppedRun(
        state.sessionsDir(),
        producer.promise,
        undefined,
        (runs, runId) => {
          runs.retireBuffer(runId, ["saved"]);
          runs.updateBuffer(runId, { itemId: "saved", text: "Saved." });
          if (name === "but did not publish") {
            const item = runs.runs.get(runId)?.assistantItems?.get("saved");
            expectDefined(item, "saved item").published = false;
          }
          for (const text of tail) {
            runs.updateBuffer(runId, { itemId: "tail", text });
          }
        },
      );
      try {
        run.stop();
        producer.resolve(undefined);
        await expect(run.entry.adapter.abortedPartialSave).resolves.toBeUndefined();
        const saved = (await loadTranscriptEvents(run.scope)).filter(
          (event) => (event as { type?: string }).type === "message",
        );
        expect(saved).toEqual([
          expect.objectContaining({
            message: expect.objectContaining({
              content: [
                { type: "text", text: modelText },
                { type: "text", text: "[Response interrupted]" },
              ],
              openclawDisplayContent: display,
              openclawAbort: { aborted: true, origin: "rpc", runId: run.runId },
            }),
          }),
        ]);
      } finally {
        producer.resolve(undefined);
        await run.entry.adapter.abortedPartialSave;
        run.registration.cleanup();
      }
    }),
);

it("saves a stopped reply once the full disk has space again", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      diskFull.enable();
      run.stop();
      producer.resolve(undefined);
      await vi.waitFor(() =>
        expect(run.warn).toHaveBeenCalledWith(expect.stringContaining("disk is full")),
      );
      expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
      diskFull.disable();
      await expect(run.entry.adapter.abortedPartialSave).resolves.toBeUndefined();
      const saved = (await loadTranscriptEvents(run.scope)).filter(
        (event) => (event as { type?: string }).type === "message",
      );
      expect(saved).toHaveLength(1);
      expect(run.broadcast).not.toHaveBeenCalled();
    } finally {
      diskFull.disable();
      await run.entry.adapter.abortedPartialSave;
      run.registration.cleanup();
    }
  }));

it.each(["shared turn history", "normal runner"] as const)(
  "shows an answer once when the %s saved it after the stop",
  (writer) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const producer = createDeferred<unknown>();
      const source = { itemId: "saved" };
      const run = await armStoppedRun(
        state.sessionsDir(),
        producer.promise,
        undefined,
        (runs, runId) => {
          runs.updateBuffer(
            runId,
            { itemId: "saved", text: "Saved." },
            writer === "normal runner" ? source : undefined,
          );
          runs.updateBuffer(runId, { itemId: "tail", text: "Tail." });
        },
      );
      const answer = {
        ...makeAgentAssistantMessage({ content: [{ type: "text", text: "Saved." }] }),
        stopReason: "toolUse" as const,
      };
      try {
        run.stop();
        if (writer === "normal runner") {
          const manager = await SessionManager.openAsync(run.scope, state.workspaceDir);
          installSessionToolResultGuard(manager);
          bindAgentAssistantSource(answer, source);
          await persistAgentSessionMessage(manager, answer, {
            invalidateSerializedPrefixCache: false,
          });
        } else {
          await createSessionTurnHistory({ ...run.scope, runId: run.runId }).append(
            [{ ...answer, idempotencyKey: "row" }],
            { itemIds: ["saved"] },
          );
        }
        producer.resolve(undefined);
        await expect(run.entry.adapter.abortedPartialSave).resolves.toBeUndefined();
        const shown = (await loadTranscriptEvents(run.scope)).flatMap((event) => {
          const message = (event as { message?: Record<string, unknown> }).message;
          return message ? [message.openclawDisplayContent ?? message.content] : [];
        });
        expect(shown).toEqual([
          [{ type: "text", text: "Saved." }],
          [{ type: "text", text: "Tail." }],
        ]);
      } finally {
        producer.resolve(undefined);
        await run.entry.adapter.abortedPartialSave;
        run.registration.cleanup();
      }
    }),
);

it.for(["discard", "reject"] as const)(
  "settles the pending Stop lookup before %s returns",
  (outcome, test) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const producer = createDeferred<unknown>();
      const run = await armStoppedRun(state.sessionsDir(), producer.promise);
      const cancelled = createDeferred();
      const release = createDeferred();
      const settled: string[] = [];
      using read = vi
        .spyOn(sessionWorker, "loadGatewaySessionEntryReadOnlyInWorker")
        .mockImplementationOnce(async ({ signal }) => {
          signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
          await release.promise;
          settled.push("lookup");
          throw new Error("Snapshot withdrawn");
        });
      try {
        run.stop();
        const save = expectDefined(run.entry.adapter.abortedPartialSave, "partial save").then(
          (result) => {
            settled.push("save");
            return result;
          },
        );
        if (outcome === "reject") {
          producer.reject(new Error("Producer settlement failed"));
        } else {
          producer.resolve(
            new FailoverError("Producer validation failed", {
              reason: "format",
              code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE,
            }),
          );
        }
        expect(
          await withinTest(
            Promise.race([cancelled.promise.then(() => "cancelled"), save.then(() => "returned")]),
            test.signal,
          ),
        ).toBe("cancelled");
        expect(read.mock.calls[0]?.[0].pointRead).toBe(true);
        release.resolve();
        expect(await save).toBe(
          outcome === "reject" ? partial.ABORTED_PARTIAL_PERSISTENCE_WARNING : undefined,
        );
        expect(settled).toEqual(["lookup", "save"]);
        expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
      } finally {
        release.resolve();
        producer.resolve(undefined);
        await run.entry.adapter.abortedPartialSave;
        run.registration.cleanup();
      }
    }),
);

it.each([
  ["rejected partial", CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE, false, false],
  ["wrapped rejected partial", CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE, true, false],
  ["unrelated format failure", undefined, false, true],
] as const)("honors the settled producer's %s", (_name, code, wrapped, retained) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      run.stop();
      const save = run.entry.adapter.abortedPartialSave;
      expect(save).toBeDefined();
      expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
      const failure = new FailoverError("Producer validation failed", { reason: "format", code });
      producer.resolve(
        wrapped ? new Error("Wrapped producer failure", { cause: failure }) : failure,
      );
      await save;
      const message = expect.objectContaining({
        role: "assistant",
        openclawDisplayContent: [{ type: "text", text: run.text }],
      });
      expect(await loadTranscriptEvents(run.scope)).toEqual(
        retained ? expect.arrayContaining([expect.objectContaining({ message })]) : run.before,
      );
      expect(run.warn).not.toHaveBeenCalled();
    } finally {
      producer.resolve(undefined);
      await run.entry.adapter.abortedPartialSave;
      run.registration.cleanup();
    }
  }),
);

it("reports the partial as unsaved when the producer's completion rejects", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      run.stop();
      producer.reject(new Error("Producer settlement failed"));
      await expect(run.entry.adapter.abortedPartialSave).resolves.toBe(
        partial.ABORTED_PARTIAL_PERSISTENCE_WARNING,
      );
      expect(run.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({
          runId: run.runId,
          state: "error",
          stopReason: "aborted-partial-persistence-failed",
        }),
        expect.anything(),
      );
      expect(run.warn).toHaveBeenCalledWith(expect.stringContaining("Producer settlement failed"));
      expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
    } finally {
      run.registration.cleanup();
    }
  }));

it.each(["logical", "physical"] as const)(
  "does not save a stopped reply after a %s store switch with the same session ID",
  (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const original = state.statePath("original", "catalog.sqlite");
      const replacement = state.statePath("replacement", "catalog.sqlite");
      const alias = state.statePath("selected");
      const physicalOnly = change === "physical";
      let selected = physicalOnly ? path.join(alias, "catalog.sqlite") : original;
      if (physicalOnly) {
        await symlink(path.dirname(original), alias, "junction");
      }
      const producer = createDeferred<unknown>();
      const run = await armStoppedRun(state.sessionsDir(), producer.promise, {
        original,
        current: () => selected,
        capturePhysical: physicalOnly,
      });
      try {
        const replacementScope = { ...run.scope, storePath: replacement };
        await replaceSessionEntry(replacementScope, {
          sessionId: run.scope.sessionId,
          updatedAt: 1,
        });
        const before = await loadTranscriptEvents(replacementScope);
        if (physicalOnly) {
          await rm(alias);
          await symlink(path.dirname(replacement), alias, "junction");
        } else {
          selected = replacement;
        }

        run.stop();
        producer.resolve(undefined);
        const saveWarning = await run.entry.adapter.abortedPartialSave;
        expect(await loadTranscriptEvents(replacementScope)).toEqual(before);
        expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
        expect(saveWarning).toBe(partial.ABORTED_PARTIAL_PERSISTENCE_WARNING);
        expect(run.broadcast).toHaveBeenCalledWith(
          "chat",
          expect.objectContaining({ stopReason: "aborted-partial-persistence-failed" }),
          expect.anything(),
        );
      } finally {
        producer.resolve(undefined);
        await run.entry.adapter.abortedPartialSave;
        run.registration.cleanup();
      }
    }),
);
