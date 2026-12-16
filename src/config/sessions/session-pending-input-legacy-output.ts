import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { preparePendingInputStore, type PendingInputScope } from "./session-pending-input-store.js";
import type { SessionPendingInputRow } from "./session-pending-input.types.js";

/** Retire only this durable input; never turn its bytes into model input or borrow an operator. */
export async function retireLegacyOwedOutput(
  target: PendingInputScope & { storePath: string },
  input: SessionPendingInputRow | { idempotencyKey: string },
  assertCurrent: () => void,
): Promise<void> {
  const entry = await readSessionEntryReadOnlyInWorker(target, assertCurrent);
  if (entry?.sessionId !== target.sessionId) {
    throw new Error("Legacy output conversation changed");
  }
  const lifecycleRevision = entry.lifecycleRevision ?? null;
  const store = await preparePendingInputStore(target, assertCurrent);
  try {
    if (store.sessionActor) {
      throw new Error("Restart output requires a durable session");
    }
    let row: SessionPendingInputRow;
    if ("idempotencyKey" in input) {
      const snapshot = await store.read({
        kind: "stage",
        sessionKey: store.sessionKey,
        sessionId: target.sessionId,
        idempotencyKey: input.idempotencyKey,
        trackCompletion: false,
      });
      if (snapshot.kind !== "stage" || !snapshot.current) {
        throw new Error("Owed result lost its original conversation");
      }
      if (snapshot.existing?.state !== "queued" || snapshot.existing.consumed_event_id != null) {
        return;
      }
      row = snapshot.existing;
    } else {
      row = input;
    }
    const receipt = await store.mutate(
      {
        kind: "finish",
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        idempotencyKey: row.idempotency_key,
        runId: row.run_id,
        requestHash: row.request_hash,
        lifecycleGeneration: row.lifecycle_generation,
        inputId: row.input_id,
        disposition: "cancelled",
        endCause: "restart-unrecoverable",
        legacyOwedOutput: { expectedLifecycleRevision: lifecycleRevision },
      },
      assertCurrent,
    );
    if (receipt.legacyOwedOutputAppended) {
      await publishTranscriptUpdate(
        { ...target, expectedLifecycleRevision: lifecycleRevision ?? undefined },
        {
          lifecycleRevision: lifecycleRevision ?? undefined,
        },
      );
    }
  } finally {
    await store.release();
  }
}
