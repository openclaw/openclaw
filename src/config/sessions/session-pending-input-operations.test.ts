import { channel } from "node:diagnostics_channel";
import { serialize } from "node:v8";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { isSqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { classifyWorkerTask } from "../../infra/sqlite-worker-request-class.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { fold, owe, retireUnusedInput, withhold } from "../../sessions/owed.js";
import { readWithdrawnUserTurnInputId } from "../../sessions/user-turn-transcript-admission.js";
import { completeUserTurnProcessing } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../../state/openclaw-agent-db-readonly-scope.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../../state/openclaw-agent-pending-inputs-schema.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { resolveSessionStorePathCore } from "./paths.js";
import {
  listSessionPendingInputs,
  stageSessionPendingInput,
  type SessionPendingInputReceipt,
} from "./session-accessor.pending-inputs.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import { prepareSessionHistoryReadOperation } from "./session-history-read-operation.worker.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import { mutatePendingInput, readPendingInput } from "./session-pending-input-operations.kernel.js";
import type { PendingInputMutation } from "./session-pending-input-operations.types.js";
import { preparePendingInputStore } from "./session-pending-input-store.js";
import { readOwedKind } from "./session-pending-input-value.js";
import { interceptPendingInputWorker } from "./session-pending-input.test-support.js";

afterEach(() => resetConfigRuntimeState());

const scope = {
  agentId: "main",
  sessionKey: "agent:main:pending-worker-settlement",
  sessionId: "pending-worker-settlement",
};
const message = (runId: string) => ({
  role: "user" as const,
  content: `Synthetic pending input ${runId}`,
  timestamp: 1,
  idempotencyKey: `${runId}:user`,
});
const sessionEntry = () => ({ sessionId: scope.sessionId, updatedAt: 1 });
const ok = () => buildAgentRunTerminalOutcome({ status: "ok" });

function interceptPublication(
  phase: "transaction" | "commit",
  intercept: (publication: Record<string, unknown>) => void,
) {
  return probe.admission(admission, (request, grant, callback) => {
    const facts = request.facts;
    if (request.stage === phase && isRecord(facts) && isRecord(facts.publication)) {
      intercept(facts.publication);
    }
    callback(request, grant);
  });
}

function makeRecorder(runId: string, storePath?: string, trackInputCompletion?: boolean) {
  return createUserTurnTranscriptRecorder({
    message: message(runId),
    target: { ...scope, storePath, sessionEntry: sessionEntry() },
    trackInputCompletion,
  });
}

async function stageRecorder(runId: string, storePath?: string, tracked?: boolean) {
  const recorder = makeRecorder(runId, storePath, tracked);
  expect(await recorder.stageApproved!({ runId, assertCurrent() {} })).toBe(true);
  return recorder;
}

it("uses legacy completion only when async completion is absent", async () => {
  setRuntimeConfigSnapshot({});
  const outcome = ok();
  const legacy = vi.fn(() => outcome);
  const recorder = {
    ...makeRecorder("legacy"),
    completeProcessingAsync: undefined,
    completeProcessing: legacy,
  };
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const plugin = new PluginInstance("pending-input-legacy-recorder");
  try {
    await plugin.run(async () => {
      expect(await completeUserTurnProcessing(recorder, outcome)).toEqual(outcome);
      expect(await completeUserTurnProcessing(recorder, outcome)).toEqual(outcome);
    });
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("completeProcessingAsync"),
      { code: "DEP_PLUGIN_SDK", type: "DeprecationWarning" },
    );
    expect(
      await completeUserTurnProcessing(
        { ...recorder, completeProcessingAsync: async () => undefined },
        outcome,
      ),
    ).toBeUndefined();
    await expect(
      completeUserTurnProcessing(
        {
          ...recorder,
          completeProcessingAsync: () => Promise.reject(new Error("Async completion failed")),
        },
        outcome,
      ),
    ).rejects.toThrow("Async completion failed");
    expect(legacy).toHaveBeenCalledTimes(2);
  } finally {
    warning.mockRestore();
    await plugin.dispose();
  }
});

function createFixture() {
  setRuntimeConfigSnapshot({});
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
  writeSessionEntry(database, scope.sessionKey, sessionEntry());
  const rows = (table: string, columns = "*") =>
    database.db.prepare(`SELECT ${columns} FROM ${table}`).all();
  return {
    database,
    stage: async (runId: string, assertCurrent = () => {}, trackCompletion = false) =>
      expectDefined(
        await stageSessionPendingInput(scope, {
          runId,
          message: message(runId),
          assertCurrent,
          trackCompletion,
        }),
        "Expected accepted input custody",
      ),
    pending: () => rows("session_pending_inputs ORDER BY seq", "run_id, state, request_hash"),
    completions: () => rows("session_input_completions"),
    rows,
  };
}

function withFixture(run: (fixture: ReturnType<typeof createFixture>) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, () => run(createFixture()));
}

it("supports synchronous recorder completion during compatibility", () =>
  withFixture(async ({ pending, rows }) => {
    const recorder = await stageRecorder("host-legacy", undefined, true);
    const outcome = ok();
    expect(recorder.completeProcessing!(outcome)).toEqual(outcome);
    expect(recorder.getProcessingCompletion!()).toEqual(outcome);
    expect(rows("session_input_completions", "outcome_json")).toEqual([
      { outcome_json: JSON.stringify(outcome) },
    ]);
    expect(pending()).toEqual([]);
    expect(await recorder.completeProcessingAsync?.(outcome)).toEqual(outcome);
    await recorder.waitForPendingInputSettlement!();
  }));

it("lets the exec wake turn adopt its owed row and keeps the row's owed kind", () =>
  withFixture(async ({ rows }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const owed = {
      id: "exec:owed-wake",
      to: chatRef({ ...scope, storePath }),
      kind: "exec" as const,
      text: "Exec completed (owed-wake, code 0, 1s)",
    };
    await owe(owed);
    await owe(owed);
    const adopted = expectDefined(
      await stageSessionPendingInput(scope, {
        runId: "exec-wake-turn",
        message: {
          role: "user",
          content: owed.text,
          timestamp: 2,
          idempotencyKey: owed.id,
          provenance: { kind: "internal_system", sourceTool: "exec" },
        },
        assertCurrent() {},
      }),
      "Expected the wake turn to adopt the owed row",
    );
    expect(adopted.state).toBe("queued");
    const stored = rows("session_pending_inputs", "run_id, message_json") as Array<{
      run_id: string;
      message_json: string;
    }>;
    expect(stored.map((row) => row.run_id)).toEqual(["exec-wake-turn"]);
    expect(readOwedKind(stored[0]!.message_json)).toBe("exec");
    adopted.finish("cancelled", "failed");
    await adopted.settled?.();
  }));

it("folds a shared turn's owed results into one stored row in one write", () =>
  withFixture(async ({ rows }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const to = chatRef({ ...scope, storePath });
    const first = { id: "exec:first", to, kind: "exec" as const, text: "Exec completed (first)" };
    const second = {
      id: "exec:second",
      to,
      kind: "exec" as const,
      text: "Exec completed (second)",
    };
    const originFacts = {
      sourceRunId: "launch-A",
      operatorSource: { kind: "unavailable" as const, reason: "no-source" as const },
    };
    await owe({ ...first, originFacts });
    await owe({ ...second, originFacts });
    await fold({ ...first, text: `${first.text}\n${second.text}` }, [second]);
    const stored = rows("session_pending_inputs", "idempotency_key, message_json") as Array<{
      idempotency_key: string;
      message_json: string;
    }>;
    expect(stored.map((row) => row.idempotency_key)).toEqual(["exec:first"]);
    expect(JSON.parse(stored[0]!.message_json)).toMatchObject({
      content: "Exec completed (first)\nExec completed (second)",
      kind: "exec",
      originFacts,
    });
  }));

it("recognizes a combined command result after losing its commit confirmation", () =>
  withFixture(async ({ rows }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const to = chatRef({ ...scope, storePath });
    const first = { id: "exec:first", to, kind: "exec" as const, text: "first" };
    const second = { ...first, id: "exec:second", text: "second" };
    await owe(first);
    await owe(second);
    let writes = 0;
    using _ = interceptPendingInputWorker((store, context) => {
      let admitted: admission.SqliteWorkerOperationAdmission | undefined;
      context.onAdmission = (value) => {
        admitted = value;
      };
      return {
        execute: async (command, options) => {
          const result = await store.execute(command, options);
          if (command.type === "session.pendingInputs.mutate") {
            writes++;
            const observed = expectDefined(admitted, "Expected a native admission");
            expect(observed.settlement?.kind).toBe("completed");
            vi.spyOn(observed, "settlement", "get").mockReturnValue({
              ...observed.settlement,
              kind: "unknown",
            });
            throw new Error("Lost fold confirmation");
          }
          return result;
        },
      };
    });
    await fold({ ...first, text: "first\nsecond" }, [second]);
    expect(writes).toBe(1);
    expect(rows("session_pending_inputs", "idempotency_key, state")).toEqual([
      { idempotency_key: first.id, state: "queued" },
    ]);
  }));

it.each(["first", "last"])("refuses a shared exec turn after its %s result is stopped", (stopped) =>
  withFixture(async ({ rows }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const to = chatRef({ ...scope, storePath });
    const result = (id: string) => ({ id, to, kind: "exec" as const, text: id });
    const first = result("exec:first");
    const other = result("exec:other");
    const last = result("exec:last");
    for (const item of [first, other, last]) {
      await owe(item);
    }
    await withhold(stopped === "first" ? first : last, "user-stop");
    const snapshot = () =>
      rows(
        "session_pending_inputs ORDER BY seq",
        "idempotency_key, state, end_cause, message_json",
      );
    const before = snapshot();
    await expect(
      fold({ ...first, text: [first.text, other.text, last.text].join("\n") }, [other, last]),
    ).rejects.toBeInstanceOf(SessionPendingInputCustodyError);
    expect(snapshot()).toEqual(before);
  }),
);

it.each([
  { input: "queued", unused: true },
  { input: "missing", unused: true },
  { input: "failed", unused: true },
  { input: "user-stop", unused: false },
] as const)("reports whether a $input input can be replaced", ({ input, unused }) =>
  withFixture(async ({ rows }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const saved = {
      id: "wake:user",
      to: chatRef({ ...scope, storePath }),
      kind: "exec" as const,
      text: "Saved wake",
    };
    if (input !== "missing") {
      await owe(saved);
    }
    if (input === "failed" || input === "user-stop") {
      await withhold(saved, input);
    }
    expect(await retireUnusedInput(saved)).toBe(unused);
    expect(rows("session_pending_inputs WHERE state = 'queued'")).toEqual([]);
  }),
);

it.each([
  { stopReason: "rpc", unused: false },
  { stopReason: "restart", unused: true },
])("replaces an input cancelled by $stopReason: $unused", ({ stopReason, unused }) =>
  withFixture(async ({ stage, completions }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const input = await stage("wake", undefined, true);
    await input.completeAsync!(
      buildAgentRunTerminalOutcome({ status: "error", error: "cancelled", stopReason }),
    );
    input.finish("cancelled", "restart-unrecoverable");
    await input.settled?.();
    expect(completions()).toHaveLength(1);
    expect(await retireUnusedInput({ id: "wake:user", to: chatRef({ ...scope, storePath }) })).toBe(
      unused,
    );
  }),
);

it("reads current membership at staging admission and rejects a replaced session", () =>
  withFixture(async ({ database }) => {
    ensureSessionPendingInputsSchema(database.db);
    const identity = {
      ...scope,
      idempotencyKey: "cohort:user",
      runId: "cohort",
      requestHash: "cohort-hash",
      lifecycleGeneration: "cohort-generation",
      authorityAgentId: "main",
    };
    const expected = readPendingInput(database, {
      ...identity,
      kind: "stage",
      trackCompletion: false,
    });
    if (expected.kind !== "stage") {
      throw new Error("Expected staging snapshot");
    }
    const input: PendingInputMutation = {
      ...identity,
      kind: "stage",
      expected,
      trackCompletion: false,
      inputId: "cohort-input",
      messageJson: JSON.stringify(message("cohort")),
    };
    database.db
      .prepare(
        "INSERT INTO session_members (session_key, identity_id, added_by, added_at) VALUES (?, ?, ?, ?)",
      )
      .run(scope.sessionKey, "new-member", "owner", 2);
    const admissions: unknown[] = [];
    const mutate = () =>
      mutatePendingInput(
        input,
        {
          admit: (stage, facts) => {
            if (stage === "transaction") {
              admissions.push(facts);
            }
          },
          writeTransaction: (_label, _owner, run) =>
            runOpenClawAgentWriteTransaction(run, { agentId: "main" }),
        },
        () => {},
      );
    expect(mutate().stagedInput).toMatchObject({ input_id: "cohort-input", state: "queued" });
    expect(admissions).toMatchObject([
      {
        authority: {
          entry: { sessionId: scope.sessionId },
          members: [{ identityId: "new-member" }],
        },
      },
    ]);
    writeSessionEntry(database, scope.sessionKey, {
      sessionId: "replacement-session",
      updatedAt: 2,
    });
    expect(mutate).toThrow("no longer owns the admitted session");
  }));

it("stages and settles user turns without caller-thread SQL or duplicate receipt replies", () =>
  withFixture(async ({ database, pending, rows }) => {
    const recorder = makeRecorder("completed", database.path, true);
    let cancelled: SessionPendingInputReceipt | undefined;
    const replyBytes = new Map<string, number[]>();
    const replies = interceptPendingInputWorker((worker) => ({
      execute: async (command, options) => {
        const result = await worker.execute(command, options);
        if (command.type === "session.pendingInputs.mutate" && isRecord(command.input)) {
          const kind = String(command.input.kind);
          replyBytes.set(kind, [...(replyBytes.get(kind) ?? []), serialize(result).byteLength]);
        }
        return result;
      },
    }));
    const sql = observeHostDataSql();
    try {
      expect(await recorder.stageApproved?.({ runId: "completed", assertCurrent() {} })).toBe(true);
      expect(sql.queries).toEqual([]);
      cancelled = expectDefined(
        await stageSessionPendingInput(scope, {
          runId: "cancelled",
          message: { ...message("cancelled"), content: "Synthetic input. ".repeat(2048) },
          assertCurrent() {},
        }),
        "Expected accepted input custody",
      );
      const outcome = ok();
      expect(await completeUserTurnProcessing(recorder, outcome)).toEqual(outcome);
      expect(recorder.getProcessingCompletion?.()).toEqual(outcome);
      recorder.finishPendingInput?.("interrupted", "failed");
      cancelled.finish("cancelled", "failed");
      expect(() => cancelled?.run(() => {})).toThrow(SessionPendingInputCustodyError);
      await Promise.all([recorder.waitForPendingInputSettlement?.(), cancelled.settled?.()]);
      expect(sql.queries).toEqual([]);
      expect([...replyBytes.keys()].toSorted()).toEqual(["complete", "finish", "stage"]);
      for (const sizes of replyBytes.values()) {
        expect(Math.max(...sizes)).toBeLessThan(32);
      }
    } finally {
      sql.restore();
      recorder.finishPendingInput?.("interrupted", "failed");
      cancelled?.finish("interrupted", "failed");
      await Promise.all([recorder.waitForPendingInputSettlement?.(), cancelled?.settled?.()]);
      replies.mockRestore();
    }
    expect(pending()).toMatchObject([{ run_id: "cancelled", state: "cancelled" }]);
    expect(rows("session_input_completions", "run_id, succeeded")).toEqual([
      { run_id: "completed", succeeded: 1 },
    ]);
  }));

it.each(["cancelled", "consumed", "failed"] as const)(
  "reports a withdrawn input only after confirmed cancellation: %s",
  (result) =>
    withFixture(async ({ database, pending: readPending }) => {
      const recorder = await stageRecorder(result, database.path);
      const pending = expectDefined(
        (await listSessionPendingInputs(scope)).items[0],
        "Expected accepted input",
      );
      expect(readWithdrawnUserTurnInputId(recorder)).toBeUndefined();
      if (result === "consumed") {
        await recorder.persistApproved();
        expect(recorder.isPendingInputConsumed?.()).toBe(true);
      }
      const spy = interceptPublication("commit", ({ receipt }) => {
        if (result === "failed" && isRecord(receipt) && receipt.operation === "finish") {
          throw new Error("Synthetic cancellation commit refused");
        }
      });
      try {
        recorder.finishPendingInput?.("cancelled", "failed");
        expect(readWithdrawnUserTurnInputId(recorder)).toBeUndefined();
        if (result === "failed") {
          await expect(recorder.waitForPendingInputSettlement?.()).rejects.toThrow(
            "Synthetic cancellation commit refused",
          );
        } else {
          await recorder.waitForPendingInputSettlement?.();
        }
        expect(readWithdrawnUserTurnInputId(recorder)).toBe(
          result === "cancelled" ? pending.id : undefined,
        );
        expect(readPending()).toMatchObject(
          result === "consumed"
            ? []
            : [{ run_id: result, state: result === "failed" ? "queued" : "cancelled" }],
        );
      } finally {
        spy.mockRestore();
        recorder.finishPendingInput?.("interrupted", "failed");
        await Promise.allSettled([recorder.waitForPendingInputSettlement?.()]);
      }
    }),
);

it("retains cancellation custody while completion waits", ({ signal }) =>
  withFixture(async ({ stage }) => {
    const receipt = await stage("cancelling", () => {}, true);
    await listSessionPendingInputs(scope);
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const spy = interceptPendingInputWorker((worker) => ({
      execute: async (command, options) => {
        if (
          command.type === "session.pendingInputs.mutate" &&
          isRecord(command.input) &&
          command.input.kind === "complete"
        ) {
          entered.resolve();
          await release.promise;
        }
        return worker.execute(command, options);
      },
    }));
    const outcome = buildAgentRunTerminalOutcome({
      status: "error",
      error: "Synthetic retryable provider failure",
    });
    const completion = expectDefined(receipt.completeAsync?.(outcome), "Expected async completion");
    try {
      await entered.waitBefore(completion, "Completion skipped its worker", signal);
      receipt.finish("cancelled", "failed");
      expect(() => receipt.run(() => {})).toThrow(SessionPendingInputCustodyError);
      expect(await withinTest(listSessionPendingInputs(scope), signal)).toMatchObject({
        items: [{ id: receipt.inputId, state: "queued" }],
      });
      release.resolve();
      expect(await completion).toEqual(outcome);
      await receipt.settled?.();
      expect(await listSessionPendingInputs(scope)).toMatchObject({
        items: [{ id: receipt.inputId, state: "cancelled" }],
      });
    } finally {
      release.resolve();
      spy.mockRestore();
      receipt.finish("cancelled", "failed");
      await Promise.allSettled([completion, receipt.settled?.()]);
    }
  }));

it.each(["transaction", "commit"] as const)(
  "refuses staging custody when the run ends at %s",
  (phase) =>
    withFixture(async ({ stage, pending }) => {
      let current = true;
      let revoked = false;
      const spy = interceptPublication(phase, ({ kind }) => {
        if (kind === "pending-input-settlement-custody") {
          current = false;
          revoked = true;
        }
      });
      try {
        await expect(
          stage("ended", () => {
            if (!current) {
              throw new SessionPendingInputCustodyError("Synthetic run ended during admission");
            }
          }),
        ).rejects.toBeInstanceOf(SessionPendingInputCustodyError);
        expect(revoked).toBe(true);
        expect(pending()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }),
);

it("preserves custody errors for worker-side request-hash mismatches", () =>
  withFixture(async ({ database, stage, pending, completions }) => {
    const receipt = await stage("hash-bound", () => {}, true);
    const original = pending();
    const originalHash = original[0]?.request_hash;
    database.db
      .prepare("UPDATE session_pending_inputs SET request_hash = ? WHERE input_id = ?")
      .run("another-request", receipt.inputId);
    try {
      await expect(receipt.completeAsync?.(ok())).rejects.toBeInstanceOf(
        SessionPendingInputCustodyError,
      );
      expect(completions()).toEqual([]);
      expect(pending()).toEqual([{ ...original[0], request_hash: "another-request" }]);
    } finally {
      database.db
        .prepare("UPDATE session_pending_inputs SET request_hash = ? WHERE input_id = ?")
        .run(originalHash ?? null, receipt.inputId);
      receipt.finish("interrupted", "failed");
      await expect(receipt.settled?.()).rejects.toBeInstanceOf(SessionPendingInputCustodyError);
    }
  }));

it("refuses completion after a lifecycle change during the worker wait", () =>
  withFixture(async ({ stage, completions }) => {
    const receipt = await stage("stale-lifecycle", () => {}, true);
    let rotated = false;
    const spy = interceptPublication("transaction", ({ receipt: publicationReceipt }) => {
      if (isRecord(publicationReceipt) && publicationReceipt.operation === "complete") {
        rotateAgentEventLifecycleGeneration();
        rotated = true;
      }
    });
    try {
      await expect(receipt.completeAsync?.(ok())).rejects.toThrow();
      expect(rotated).toBe(true);
      expect(completions()).toEqual([]);
    } finally {
      spy.mockRestore();
      receipt.finish("interrupted", "failed");
      await expect(receipt.settled?.()).rejects.toThrow();
    }
  }));

it.each(["lost reply", "unknown settlement", "independent committed write"] as const)(
  "settles staging with %s without replaying its native write",
  (fault) =>
    withFixture(async ({ stage, pending }) => {
      let executions = 0;
      let restoreSettlement: (() => void) | undefined;
      const spy = interceptPendingInputWorker((worker, context) => {
        let staging = false;
        let nativeAdmission: admission.SqliteWorkerOperationAdmission | undefined;
        context.onAdmission = (value) => {
          if (staging) {
            nativeAdmission = value;
          }
        };
        return {
          execute: async (command, options) => {
            staging =
              command.type === "session.pendingInputs.mutate" &&
              isRecord(command.input) &&
              command.input.kind === "stage";
            const result = await worker.execute(command, options);
            if (!staging) {
              return result;
            }
            executions++;
            expect(nativeAdmission).toMatchObject({
              committed: { facts: { kind: "pending-input-settlement", operation: "stage" } },
              settlement: { kind: "completed" },
            });
            if (fault === "independent committed write") {
              runOpenClawAgentWriteTransaction(
                (database) =>
                  writeSessionEntry(database, "agent:main:independent-input", {
                    sessionId: "independent-input",
                    updatedAt: 2,
                  }),
                { agentId: scope.agentId },
              );
              return result;
            }
            if (fault === "unknown settlement") {
              const observed = expectDefined(nativeAdmission, "Expected native admission");
              const settlement = vi
                .spyOn(observed, "settlement", "get")
                .mockReturnValue({ ...observed.settlement, kind: "unknown" });
              restoreSettlement = () => settlement.mockRestore();
            }
            throw new Error("Synthetic staging reply lost after native write");
          },
        };
      });
      let receipt: SessionPendingInputReceipt | undefined;
      try {
        const result = stage("lost-result");
        if (fault === "unknown settlement") {
          await expect(result).rejects.toSatisfy((error: unknown) =>
            isSqliteWorkerError(error, "outcome-unknown"),
          );
        } else {
          receipt = await result;
          expect(receipt.run(() => "admitted once")).toBe("admitted once");
        }
        expect(executions).toBe(1);
        expect(pending()).toMatchObject([{ run_id: "lost-result", state: "queued" }]);
      } finally {
        restoreSettlement?.();
        spy.mockRestore();
        receipt?.finish("interrupted", "failed");
        await receipt?.settled?.();
      }
    }),
);

it("reads pending-input stage state on the read-only worker without waiting for the exclusive writer", ({
  signal,
}) =>
  withFixture(async () => {
    const store = await preparePendingInputStore(scope, () => {});
    const writerEntered = createDeferred();
    const releaseWriter = createDeferred();
    const heldWriter = runOpenClawAgentWorkerWrite(
      { agentId: scope.agentId, path: store.path },
      async () => {
        writerEntered.resolve();
        await releaseWriter.promise;
      },
    );
    try {
      await writerEntered.promise;
      const snapshot = await withinTest(
        store.read({
          sessionKey: store.sessionKey,
          sessionId: scope.sessionId,
          idempotencyKey: "readonly-stage:user",
          kind: "stage",
          trackCompletion: true,
        }),
        signal,
      );
      expect(snapshot).toMatchObject({ kind: "stage", current: true });
    } finally {
      releaseWriter.resolve();
      await Promise.allSettled([heldWriter, store.release()]);
    }
  }));

it("reads pending-input stage evidence in one consistent snapshot across concurrent promotion", () =>
  withFixture(async ({ database, stage }) => {
    expect(classifyWorkerTask("session-pending-input-stage")).toBe("session-pending-input-stage");
    const runId = "promoted-during-read";
    const receipt = await stage(runId, undefined, false);
    const identity = readDatabasePathIdentitySync(database.path);
    const runRead = await prepareSessionHistoryReadOperation({
      kind: "session-pending-input-stage",
      database: { agentId: scope.agentId, path: database.path },
      env: process.env,
      source: {
        agentId: scope.agentId,
        path: database.path,
        databaseIdentity: identity.key.slice(5),
        ...(identity.birthtime ? { databaseBirthtime: identity.birthtime } : {}),
      },
      input: {
        sessionKey: scope.sessionKey,
        sessionId: scope.sessionId,
        idempotencyKey: `${runId}:user`,
        kind: "stage",
        trackCompletion: false,
      },
    });
    const statements = channel("openclaw.database.statement");
    let promoted = false;
    let promotionError: unknown;
    const onStatement = (event: unknown) => {
      if (
        !promoted &&
        isRecord(event) &&
        typeof event.sql === "string" &&
        event.sql.includes("session_pending_inputs")
      ) {
        promoted = true;
        try {
          const appended = receipt.run(() =>
            appendTranscriptMessageSync(
              { ...scope, storePath: database.path },
              { message: message(runId) },
            ),
          );
          if (!appended.ok) {
            promotionError = appended.error;
          }
        } catch (error) {
          promotionError = error;
        }
      }
    };
    statements.subscribe(onStatement);
    const readOnlyScope = new OpenClawAgentDatabaseReadOnlyScope();
    try {
      const during = readOnlyScope.run({ agentId: scope.agentId, path: database.path }, () =>
        runRead(),
      ).snapshot;
      expect(promoted).toBe(true);
      expect(promotionError).toBeUndefined();
      expect(during?.existing?.run_id).toBe(runId);
      expect(during?.committed).toBeUndefined();
      const after = readOnlyScope.run({ agentId: scope.agentId, path: database.path }, () =>
        runRead(),
      ).snapshot;
      expect(after?.existing).toBeUndefined();
      expect(after?.committed?.message.idempotencyKey).toBe(`${runId}:user`);
    } finally {
      readOnlyScope.close();
      statements.unsubscribe(onStatement);
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
    }
  }));

it("orders retireUnusedInput behind an already-admitted promotion write", () =>
  withFixture(async ({ database, stage }) => {
    const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
    const runId = "wake-promoted-in-flight";
    const receipt = await stage(runId, undefined, false);
    const writerEntered = createDeferred();
    const releaseWriter = createDeferred();
    const inFlightPromotion = runOpenClawAgentWriteAdmission(
      { agentId: scope.agentId, path: database.path },
      async () => {
        writerEntered.resolve();
        await releaseWriter.promise;
        const appended = receipt.run(() =>
          appendTranscriptMessageSync(
            { ...scope, storePath: database.path },
            { message: message(runId) },
          ),
        );
        expect(appended.ok).toBe(true);
      },
    );
    await writerEntered.promise;
    const retire = retireUnusedInput({
      id: `${runId}:user`,
      to: chatRef({ ...scope, storePath }),
    });
    try {
      await vi.waitFor(() =>
        expect(
          [...SQLITE_SESSION_WRITER_QUEUES.values()].reduce((sum, q) => sum + q.pending.length, 0),
        ).toBeGreaterThanOrEqual(1),
      );
      releaseWriter.resolve();
      await inFlightPromotion;
      await expect(retire).resolves.toBe(false);
    } finally {
      releaseWriter.resolve();
      await Promise.allSettled([inFlightPromotion, retire]);
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
    }
  }));
