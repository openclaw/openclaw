import { assert, describe, expect, it } from "vitest";
import { createSessionActorMemoryPending } from "./session-actor-memory-pending.js";
import { createMemoryTestState } from "./session-actor-memory-publication.test-support.js";
import type {
  PendingInputCustodyGrant,
  PendingInputMutation,
} from "./session-pending-input-operations.types.js";

const scope = {
  sessionKey: "agent:main:dashboard:incognito-pending-test",
  sessionId: "session-1",
  idempotencyKey: "input-key",
};
const owner = {
  ...scope,
  runId: "run-1",
  requestHash: "hash-1",
  lifecycleGeneration: "lifecycle-1",
};
const message = {
  role: "user",
  content: "original",
  timestamp: 1,
  idempotencyKey: scope.idempotencyKey,
};

function fixture() {
  const state = createMemoryTestState(scope.sessionKey, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    incognito: true,
  });
  const grants: Array<{ stage: string; grant: PendingInputCustodyGrant }> = [];
  const pending = createSessionActorMemoryPending(state, {
    agentId: "main",
    path: ":memory:pending-test",
    admit(stage, grant) {
      grants.push({ stage, grant: structuredClone(grant) });
    },
  });
  const stageInput = (
    overrides: Partial<Extract<PendingInputMutation, { kind: "stage" }>> = {},
  ) => {
    const expected = pending.read({ ...scope, ...overrides, kind: "stage", trackCompletion: true });
    if (expected.kind !== "stage") {
      throw new Error("Expected stage snapshot");
    }
    return {
      ...owner,
      kind: "stage" as const,
      expected,
      trackCompletion: true,
      inputId: "input-1",
      messageJson: JSON.stringify(message),
      ...overrides,
    };
  };
  const stageMany = (count: number) => {
    for (let index = 1; index <= count; index++) {
      pending.mutate(
        stageInput({
          idempotencyKey: `key-${index}`,
          inputId: `input-${index}`,
          runId: `run-${index}`,
        }),
      );
    }
  };
  const source = (pendingOnly = true, sessionId = scope.sessionId) =>
    pending.read({ ...scope, sessionId, kind: "source", pendingOnly });
  const finish = (requestHash = owner.requestHash) =>
    pending.mutate({
      ...owner,
      kind: "finish",
      endCause: "failed",
      inputId: "input-1",
      requestHash,
      disposition: "cancelled",
    }).withdrawnInputId;
  const complete = (
    outcome: Extract<PendingInputMutation, { kind: "complete" }>["outcome"],
    runId = owner.runId,
  ) => pending.mutate({ ...owner, runId, kind: "complete", outcome }).outcome;
  return { state, pending, grants, stageInput, stageMany, source, finish, complete };
}

describe("memory actor pending input custody", () => {
  it("keeps every input intact when a shared exec turn includes a cancelled result", () => {
    const { state, pending, stageInput, stageMany } = fixture();
    stageMany(2);
    pending.mutate(stageInput({ inputId: "stopped" }));
    pending.mutate({
      ...owner,
      kind: "finish",
      inputId: "stopped",
      endCause: "user-stop",
      disposition: "cancelled",
    });
    const before = structuredClone(state.pendingInputs);
    const shared = stageInput({
      idempotencyKey: "key-1",
      inputId: "input-1",
      messageJson: JSON.stringify({ ...message, content: "combined" }),
    });
    for (const keys of [["key-2", scope.idempotencyKey], ["key-1"], ["key-2", "key-2"]]) {
      expect(() => pending.mutate({ ...shared, absorbedIdempotencyKeys: keys })).toThrow(
        "Shared exec result is no longer queued",
      );
      expect(state.pendingInputs).toEqual(before);
    }
    pending.mutate({ ...shared, absorbedIdempotencyKeys: ["key-2"] });
    expect([...state.pendingInputs.keys()]).toEqual(["key-1", scope.idempotencyKey]);
  });

  it("stores an edited message in the original's place and keeps only one of them", () => {
    const { state, pending, stageInput, stageMany } = fixture();
    stageMany(2);
    const original = state.pendingInputs.get("key-1");
    const replace = (name: string) =>
      pending.mutate(
        stageInput({
          idempotencyKey: name,
          inputId: name,
          runId: name,
          replacesIdempotencyKey: "key-1",
        }),
      );
    replace("edited");
    const rows = () => [...state.pendingInputs.values()].toSorted((a, b) => a.seq - b.seq);
    expect(rows()).toMatchObject([
      { run_id: "edited", state: "queued", accepted_at: original?.accepted_at },
      { run_id: "run-2", state: "queued" },
      { run_id: "run-1", state: "cancelled", end_cause: "delete" },
    ]);
    const before = structuredClone(rows());
    expect(() => replace("second-edit")).toThrow("no longer waiting");
    expect(rows()).toEqual(before);
  });

  it("reads its writes and adopts the canonical input when a retry proposes new bytes", () => {
    const { state, pending, stageInput, source } = fixture();
    const before = stageInput();
    const first = pending.mutate(before);
    expect(source()).toMatchObject({
      current: true,
      pending: { input_id: "input-1", message_json: JSON.stringify(message) },
    });
    expect(() => pending.mutate(before)).toThrow("Pending input changed before staging committed");
    const retried = pending.mutate(
      stageInput({
        inputId: "retry-id",
        messageJson: JSON.stringify({ ...message, content: "retry" }),
      }),
    );
    expect(retried.stagedInput).toEqual(first.stagedInput);
    expect(state.hot.pendingInputs).toHaveLength(1);
    expect(state.hot.pendingInputs?.[0]).not.toHaveProperty("message_json");
    assert(retried.stagedInput, "Expected staged input");
    retried.stagedInput.message_json = "caller mutation";
    expect(source()).toMatchObject({ pending: { message_json: JSON.stringify(message) } });
  });

  it("keeps recoverable outcomes replaceable and makes final completion sticky", () => {
    const { state, pending, stageInput, complete } = fixture();
    pending.mutate(stageInput());
    complete({ reason: "cancelled", status: "error", stopReason: "restart" });
    expect(state.hot.pendingInputs).toHaveLength(1);
    const completed = { reason: "completed", status: "ok" } as const;
    complete(completed);
    expect(state.hot.pendingInputs).toEqual([]);
    expect(state.hot.completionKeys).toEqual([scope.idempotencyKey]);
    expect(complete({ reason: "failed", status: "error" })).toEqual(completed);
    expect(pending.read({ ...scope, kind: "stage", trackCompletion: true })).toMatchObject({
      previous: { outcome: completed, succeeded: 1 },
    });
    expect(() => complete(completed, "other-run")).toThrow(
      "Input completion conflicts with the accepted input",
    );
  });

  it.each(["accepted", "rejected", "indeterminate"] as const)(
    "retains %s active-only source and final outcome without allowing restaging",
    (status) => {
      const { pending, stageInput, complete, finish } = fixture();
      pending.mutate(stageInput());
      const outcome = {
        status: "error",
        reason: "failed",
        activeSteer: { runId: "native-run", status },
      } as const;
      expect(complete(outcome)).toEqual(outcome);
      finish();
      expect(
        pending.read({ ...scope, kind: "source", pendingOnly: false, includeCompletion: true }),
      ).toMatchObject({
        pending: { state: "cancelled", message_json: JSON.stringify(message) },
        completion: outcome,
      });
      expect(complete({ reason: "completed", status: "ok" })).toEqual(outcome);
      const snapshot = pending.read({ ...scope, kind: "stage", trackCompletion: true });
      expect(snapshot).toMatchObject({ previous: { outcome } });
    },
  );

  it("settles only the accepted owner and supplies current authority to admission", () => {
    const { state, pending, grants, stageInput, source, finish } = fixture();
    state.hot.members = [{ identityId: "person-1", addedAt: 1, addedBy: "person-1" }];
    assert(state.hot.entry, "Expected session");
    state.hot.entry.sessionDiffBaseline = {
      version: 1,
      sessionId: scope.sessionId,
      root: "/synthetic",
      files: [],
    };
    pending.mutate(stageInput({ authorityAgentId: "main" }));
    expect(grants.map(({ stage }) => stage)).toEqual(["transaction", "commit"]);
    expect(grants[0]?.grant.authority).toMatchObject({
      agentId: "main",
      sessionKey: scope.sessionKey,
      members: [{ identityId: "person-1" }],
      readSource: { databaseIdentity: "incarnation-1" },
    });
    expect(grants[0]?.grant.authority?.entry).not.toHaveProperty("sessionDiffBaseline");
    expect(() => finish("other-hash")).toThrow("Pending input settlement lost its accepted owner");
    expect(finish()).toBe("input-1");
    expect(source()).toMatchObject({ pending: { state: "cancelled" } });
    expect(finish()).toBeUndefined();
  });

  it("rebinds a reopened cancelled input to the run that restaged it", () => {
    const { pending, stageInput, source, finish } = fixture();
    pending.mutate(stageInput());
    expect(finish()).toBe("input-1");
    const reopened = pending.mutate(stageInput({ runId: "run-2", inputId: "input-1" }));
    expect(reopened.stagedInput).toMatchObject({
      input_id: "input-1",
      run_id: "run-2",
      state: "queued",
    });
    expect(source()).toMatchObject({ pending: { run_id: "run-2", state: "queued" } });
    expect(pending.receipts({ ...scope, runIds: ["run-1", "run-2"] })).toEqual([
      { runId: "run-2", state: "pending" },
    ]);
  });

  it("lets only one of two concurrent reopens rebind the cancelled input", () => {
    const { pending, stageInput, source, finish } = fixture();
    pending.mutate(stageInput());
    finish();
    const winner = stageInput({ runId: "run-2", inputId: "input-1" });
    const loser = stageInput({ runId: "run-3", inputId: "input-1" });
    pending.mutate(winner);
    expect(() => pending.mutate(loser)).toThrow("Pending input changed before staging committed");
    expect(source()).toMatchObject({ pending: { run_id: "run-2", state: "queued" } });
  });

  it("finds committed input when pending custody is absent and excludes other sessions", () => {
    const { state, pending, source } = fixture();
    const event = { type: "message", id: "event-1", message };
    state.events.push({ rawSeq: 1, event, eventJson: JSON.stringify(event) });
    state.hot.transcript.idempotency.push({
      key: scope.idempotencyKey,
      eventId: "event-1",
      rawSeq: 1,
    });
    expect(source(false)).toEqual({ kind: "source", current: true, committed: message });
    expect(source()).toEqual({ kind: "source", current: true });
    expect(pending.read({ ...scope, kind: "stage", trackCompletion: true })).toMatchObject({
      committed: { messageId: "event-1", message },
    });
    expect(source(false, "old-session")).toEqual({ kind: "source", current: false });
    const direct = {
      ...event,
      id: "direct-event",
      message: { ...message, idempotencyKey: "direct:user" },
    };
    state.events.push({ rawSeq: 2, event: direct, eventJson: JSON.stringify(direct) });
    state.hot.transcript.idempotency.push({ key: "direct:user", eventId: direct.id, rawSeq: 2 });
    const lookup = { ...scope, runIds: ["direct", "missing"] };
    expect(pending.receipts(lookup)).toEqual([
      { runId: "direct", state: "consumed", consumedByEventId: direct.id },
    ]);
    expect(pending.receipts({ ...lookup, sessionId: "old-session" })).toEqual([]);
    expect(pending.receipts({ ...lookup, sessionKey: "other-session" })).toEqual([]);
  });

  it("pages unconsumed inputs and reconciles receipts without exposing payloads", () => {
    const { state, pending, stageInput, stageMany } = fixture();
    stageMany(3);
    const consumed = state.pendingInputs.get("key-2")!;
    state.pendingInputs.set("key-2", { ...consumed, consumed_event_id: "event-2" });
    const page = pending.history({ ...scope, liveInputIds: ["input-1", "input-3"], limit: 1 });
    expect(page.rows.map((row) => row.input_id)).toEqual(["input-3"]);
    expect(page.total).toBe(2);
    expect(
      pending
        .history({
          ...scope,
          liveInputIds: ["input-1", "input-3"],
          limit: 1,
          before: page.nextBefore,
        })
        .rows.map((row) => row.input_id),
    ).toEqual(["input-1"]);
    expect(pending.history({ ...scope, id: "input-2" }).rows).toEqual([]);
    expect(pending.receipts({ ...scope, runIds: ["run-1", "run-2"] })).toEqual([
      { runId: "run-1", state: "pending" },
      { runId: "run-2", state: "consumed", consumedByEventId: "event-2" },
    ]);
    pending.mutate(
      stageInput({ idempotencyKey: "duplicate-run", inputId: "input-4", runId: "run-1" }),
    );
    expect(() => pending.receipts({ ...scope, runIds: ["run-1"] })).toThrow(
      "ambiguous source run IDs",
    );
  });
});
