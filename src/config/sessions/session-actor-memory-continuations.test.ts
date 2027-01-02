import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { mutateSessionGoal } from "./goals-operations.js";
import { buildCreatedSessionGoal } from "./goals-transitions.js";
import {
  stageSessionPendingInput,
  bindSessionPendingInputSources,
  readSessionSubmittedInput,
} from "./session-accessor.pending-inputs.js";
import {
  registerSessionPendingInputOwner,
  releaseSessionPendingInputOwner,
  assertSessionPendingInputLifetimeCurrent,
} from "./session-accessor.sqlite-pending-inputs.js";
import { appendTranscriptMessage } from "./session-accessor.sqlite-transcript-write.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { commitMemory, readMemory } from "./session-actor-memory-publication.test-support.js";
import { acquireSessionActorStorage } from "./session-actor-storage-acquisition.js";
import {
  runWithSessionActorStorage,
  type SessionActorStorageBinding,
} from "./session-actor-storage-binding.js";
import { listSessionPendingInputs } from "./session-pending-input-history.js";
import type { SessionPendingInputOwner } from "./session-pending-input-owner.types.js";
import { readSessionPendingInputReceiptsInWorker } from "./session-pending-input-receipts.js";
import { preparePendingInputStore } from "./session-pending-input-store.js";
import { discardSessionPendingInput } from "./session-pending-input-withdrawal.js";
import type { SessionEntry } from "./types.js";

const memoryIO = await vi.hoisted(
  () => import("../../test-utils/memory-session-io-guard.test-support.js"),
);
vi.mock("node:sqlite", memoryIO.sqlite("Memory continuation opened SQLite"));
vi.mock("node:worker_threads", memoryIO.worker("Memory continuation allocated a worker"));

const scope = {
  agentId: "main",
  sessionKey: "agent:main:dashboard:incognito-continuations",
  sessionId: "window-1",
  storePath: resolveIncognitoOpenClawAgentSqlitePath({
    agentId: "main",
    env: { OPENCLAW_STATE_DIR: "/synthetic/continuations" },
  }),
};
const authority = { assertCurrent() {}, authorize() {} };
const userMessage = (content: string, idempotencyKey: string) => ({
  role: "user" as const,
  content,
  idempotencyKey,
  timestamp: 1,
});

afterEach(() => {
  memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
});

const makePendingOwner = (
  inputId: string,
  idempotencyKey: string,
  messageJson: string,
): SessionPendingInputOwner => ({
  ...scope,
  inputId,
  transcriptInputId: inputId,
  idempotencyKey,
  messageJson,
  lifecycleGeneration: getAgentEventLifecycleGeneration(),
  databasePath: scope.storePath,
  workerDatabasePath: scope.storePath,
  assertCurrent() {},
  assertReadCurrent() {},
  finish() {},
  release() {},
  relinquish() {},
});

async function fixture(patch: Partial<SessionEntry> = {}) {
  const owner = memorySessionActorOwners.get({ agentId: scope.agentId, path: scope.storePath });
  const acquire = async (): Promise<SessionActorStorageBinding> => {
    const binding = await acquireSessionActorStorage(scope, {
      lifetime: { assertCurrent() {}, assertReadable() {} },
      authority,
      create: true,
    });
    assert(binding, "Expected memory session acquisition");
    return binding;
  };
  const binding = await acquire();
  const storage = binding.actor.storage!;
  await commitMemory(storage, "session.entry.create", {
    entry: { sessionId: scope.sessionId, updatedAt: 1, incognito: true, ...patch },
  });
  const replace = async (next: Partial<SessionEntry>) => {
    const current = await acquire();
    try {
      const entry = current.actor.snapshot(authority)?.entry;
      assert(entry, "Expected current memory entry");
      return await commitMemory(current.actor.storage!, "session.entry.replace", {
        expected: entry,
        entry: { ...entry, ...next },
      });
    } finally {
      await current.actor.release();
    }
  };
  return { owner, binding, storage, acquire, replace };
}

describe("memory continuation adapters", () => {
  it("writes an unbound Goal operation through the memory actor, idempotently by state", async () => {
    const now = Date.now();
    const { owner, binding, replace } = await fixture({
      goal: {
        ...buildCreatedSessionGoal(
          { sessionId: scope.sessionId, updatedAt: now },
          { objective: "Original" },
          now,
        ),
        id: "goal-1",
        tokenStartFresh: true,
      },
    });
    const input = {
      ...scope,
      expectedSessionId: scope.sessionId,
      operation: {
        action: "edit" as const,
        goalId: "goal-1",
        operationId: "edit-1",
        objective: "First",
      },
    };
    await binding.actor.release();
    const first = await mutateSessionGoal(input);
    expect(first.result.goal?.objective).toBe("First");
    expect(await mutateSessionGoal(input)).toEqual({ result: first.result });
    await mutateSessionGoal({
      ...input,
      operation: { ...input.operation, operationId: "edit-2", objective: "Second" },
    });
    expect(owner.readSession(scope.sessionKey, authority)?.entry?.goal?.objective).toBe("Second");
    await replace({ sessionId: "window-2" });
    await expect(mutateSessionGoal(input)).rejects.toMatchObject({
      name: "SessionGoalOperationError",
      code: "session-rebound",
    });
  });

  it("keeps live pending custody, then hides the retired window after reset", async () => {
    const { binding, storage, replace, acquire } = await fixture();
    const idempotencyKey = "pending:user";
    const messageJson = JSON.stringify(userMessage("pending", idempotencyKey));
    const expected = await readMemory(storage, "session.pendingInput.read", {
      ...scope,
      kind: "stage",
      idempotencyKey,
      trackCompletion: true,
    });
    assert(expected.kind === "stage", "Expected pending stage");
    await commitMemory(storage, "session.pendingInput.mutate", {
      ...scope,
      kind: "stage",
      idempotencyKey,
      trackCompletion: true,
      expected,
      inputId: "pending-input",
      messageJson,
      runId: "pending",
      requestHash: "hash",
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    });
    const pendingOwner = makePendingOwner("pending-input", idempotencyKey, messageJson);
    registerSessionPendingInputOwner(pendingOwner);
    try {
      await runWithSessionActorStorage(binding, async () => {
        expect(await readSessionSubmittedInput(scope, idempotencyKey)).toEqual(
          userMessage("pending", idempotencyKey),
        );
        expect(await listSessionPendingInputs(scope)).toMatchObject({
          items: [{ id: "pending-input", state: "queued" }],
        });
        await expect(discardSessionPendingInput(scope, "pending", () => {})).rejects.toThrow(
          "use Stop",
        );
      });
      await replace({ sessionId: "window-2" });
      const current = await acquire();
      await runWithSessionActorStorage(current, async () => {
        expect(await listSessionPendingInputs(scope)).toMatchObject({
          items: [],
        });
        expect(current.actor.snapshot(authority)?.entry?.sessionId).toBe("window-2");
        expect(
          await readSessionSubmittedInput({ ...scope, sessionId: "window-2" }, idempotencyKey),
        ).toBeUndefined();
      });
    } finally {
      releaseSessionPendingInputOwner(pendingOwner);
    }
  });

  it("settles input through the store adapter without losing an intervening session patch", async () => {
    const { owner, binding, replace } = await fixture();
    const idempotencyKey = "store:user";
    const pendingOwner = makePendingOwner(
      "store-input",
      idempotencyKey,
      JSON.stringify(userMessage("stored", idempotencyKey)),
    );
    registerSessionPendingInputOwner(pendingOwner);
    const guard = () => assertSessionPendingInputLifetimeCurrent(pendingOwner);
    const store = await runWithSessionActorStorage(binding, () =>
      preparePendingInputStore(scope, guard),
    );
    try {
      const read = { ...scope, idempotencyKey, kind: "stage" as const, trackCompletion: true };
      const expected = await store.read(read);
      assert(expected.kind === "stage", "Expected pending stage");
      const identity = {
        ...scope,
        idempotencyKey,
        runId: "store-run",
        requestHash: "store-request",
        lifecycleGeneration: pendingOwner.lifecycleGeneration,
      };
      await store.mutate(
        {
          ...identity,
          kind: "stage",
          expected,
          trackCompletion: true,
          inputId: pendingOwner.inputId,
          messageJson: pendingOwner.messageJson,
        },
        guard,
      );
      expect(await store.read(read)).toMatchObject({ existing: { input_id: "store-input" } });
      await replace({ label: "Intervening edit" });
      await store.mutate(
        { ...identity, kind: "complete", outcome: { reason: "completed", status: "ok" } },
        guard,
      );
      expect(await store.read(read)).toMatchObject({
        existing: undefined,
        previous: { outcome: { reason: "completed", status: "ok" } },
      });
      expect(binding.actor.snapshot(authority)?.entry?.label).toBe("Intervening edit");
      owner.close();
      expect(store.assertCurrent).toThrow();
    } finally {
      releaseSessionPendingInputOwner(pendingOwner);
      await store.release();
    }
  });

  it.each(["stage", "append"])(
    "rejects a different run before an Incognito recording %s",
    async (operation) => {
      const { binding } = await fixture();
      await binding.actor.release();
      const first = await appendTranscriptMessage(scope, {
        message: userMessage("start", "start:user"),
      });
      assert(first);
      await appendTranscriptMessage(scope, {
        message: {
          role: "assistant",
          content: "reply",
          timestamp: 2,
          __openclaw: { runId: "turn" },
        },
      });
      const send = (runId: string) => {
        const options = {
          message: userMessage("clip", "clip:user"),
          recordingLeaf: { leaf: first.messageId, runId },
        };
        return operation === "append"
          ? appendTranscriptMessage(scope, options)
          : stageSessionPendingInput(scope, { ...options, runId: "clip", assertCurrent() {} });
      };
      await expect(send("other")).rejects.toThrow("active-leaf-changed");
      const accepted = await send("turn");
      assert(accepted);
      if ("finish" in accepted) {
        accepted.finish("interrupted", "failed");
        await accepted.settled?.();
      }
    },
  );

  it("acquires unbound input custody and retains it through collected receipt callbacks", async () => {
    const { owner, binding } = await fixture();
    const message = userMessage("recorded", "recorded:user");
    const options = {
      message,
      runId: "recorded",
      requestFingerprint: "recorded-request",
      trackCompletion: true,
      assertCurrent() {},
    };
    await binding.actor.release();
    const target = scope;
    const receipt = await stageSessionPendingInput(target, options);
    assert(receipt?.completeAsync, "Expected complete input custody");
    try {
      expect(
        await readSessionPendingInputReceiptsInWorker(scope, { runIds: ["recorded"] }),
      ).toEqual([{ runId: "recorded", state: "pending" }]);
      expect(
        await receipt.run(() => readSessionSubmittedInput(scope, message.idempotencyKey)),
      ).toEqual(message);
      const collected = bindSessionPendingInputSources([receipt], {
        ...message,
        idempotencyKey: "collected:user",
      });
      expect(
        await collected?.runAsync?.(() => readSessionSubmittedInput(scope, message.idempotencyKey)),
      ).toEqual(message);
      expect(await receipt.completeAsync({ reason: "completed", status: "ok" })).toEqual({
        reason: "completed",
        status: "ok",
      });
    } finally {
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
    }
    expect(await stageSessionPendingInput(target, options)).toMatchObject({
      state: "consumed",
      completion: { reason: "completed", status: "ok" },
    });
    owner.closeSession(scope.sessionKey);
    await expect(stageSessionPendingInput(target, options)).rejects.toThrow("closed or removed");
    expect(await readSessionSubmittedInput(scope, message.idempotencyKey)).toBeUndefined();
    expect(await listSessionPendingInputs(scope)).toMatchObject({ items: [] });
    expect(await readSessionPendingInputReceiptsInWorker(scope, { runIds: ["recorded"] })).toEqual(
      [],
    );
    await expect(discardSessionPendingInput(scope, "recorded", () => {})).rejects.toThrow(
      "use Stop",
    );
    expect(owner.readSession(scope.sessionKey, authority)).toBeUndefined();
  });
});
