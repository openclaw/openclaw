import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { hasRegisteredSessionPendingInputOwner } from "./session-accessor.sqlite-pending-inputs.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import {
  prepareSqliteScope,
  resolveSqliteScope,
  resolveSqliteWriteAdmissionScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import type {
  RetiredPendingInputDismissalOutcome,
  SessionPendingInputWithdrawal,
  SessionPendingInputWithdrawalResult,
} from "./session-pending-input-withdrawal.worker.js";
import { captureSessionStoreReadTarget } from "./session-store-read-target.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import {
  settleSessionWorkerReceipt,
  type SessionWorkerReceiptAdmission,
} from "./session-worker-receipt.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

type WithdrawalScope = SessionAccessScope & { agentId: string; sessionId: string };
type WithdrawalSelection =
  | { recordingKey: string; close: boolean | "retained" }
  | { runId: string }
  | {
      inputIds: readonly string[];
      audience?: import("./session-pending-input-audience.js").PendingInputAudience;
    };

class PendingInputOwnedError extends Error {
  constructor(readonly inputIds: string[]) {
    super("Pending input is still settling; retry after its turn ends");
  }
}

function readWithdrawalResult(
  receipt: unknown,
  input: SessionPendingInputWithdrawal,
): SessionPendingInputWithdrawalResult | undefined {
  if (
    !isRecord(receipt) ||
    receipt.kind !== "session-pending-input-withdrawal" ||
    receipt.sessionKey !== input.sessionKey ||
    receipt.sessionId !== input.sessionId ||
    ("recordingKey" in input
      ? receipt.recordingKey !== input.recordingKey ||
        receipt.close !== input.close ||
        typeof receipt.outcome !== "string"
      : "lifecycleGeneration" in input
        ? receipt.lifecycleGeneration !== input.lifecycleGeneration ||
          typeof receipt.outcome !== "boolean"
        : "runId" in input
          ? receipt.runId !== input.runId || typeof receipt.outcome !== "boolean"
          : !Array.isArray(receipt.inputIds) ||
            receipt.inputIds.length !== input.inputIds.length ||
            JSON.stringify(receipt.inputIds) !== JSON.stringify(input.inputIds) ||
            !isRecord(receipt.outcome))
  ) {
    return undefined;
  }
  // SAFETY: This admission retains only this exact kernel's committed receipt.
  return receipt.outcome as SessionPendingInputWithdrawalResult;
}

async function withdrawSessionPendingInputs(
  scope: WithdrawalScope,
  selection: WithdrawalSelection,
  assertCurrent: () => void,
  pointRead?: true,
): Promise<SessionPendingInputWithdrawalResult> {
  assertCurrent();
  if (captureSessionActorStorageOwner(scope, { assertCurrent, authorize: assertCurrent })) {
    throw new Error(
      "Pending input removal is unavailable for incognito chats; use Stop to cancel execution",
    );
  }
  const env = cloneEnvWithPlatformSemantics(scope.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const target = { ...scope, env };
  const logical = resolveSqliteScope({ ...target, storePath: undefined });
  const input: SessionPendingInputWithdrawal = {
    sessionKey: logical.sessionKey,
    sessionId: target.sessionId,
    endCause: "delete",
    ...selection,
  };
  const captured = await captureSessionStoreReadTarget(
    target,
    "Pending input withdrawal changed its captured database owner",
    pointRead,
  );
  const writeAdmission = resolveSqliteWriteAdmissionScope(target);
  const withdraw = async () => {
    const resolved = await prepareSqliteScope(target);
    assertCurrent();
    const {
      options,
      identity,
      assertCurrent: assertSourceCurrent,
    } = await captured.resolve(resolved);
    assertCurrent();
    if (!identity.key.startsWith("file:")) {
      return !("inputIds" in input)
        ? false
        : { kind: "dismissed" as const, inputIds: [], runIds: [], missingIds: [...input.inputIds] };
    }
    const assertHeld = () => {
      assertSourceCurrent();
      assertCurrent();
    };
    assertHeld();
    let admitted: SessionWorkerReceiptAdmission | undefined;
    try {
      return await withSessionEntryWorker(
        options,
        undefined,
        assertHeld,
        async (execution, source) => {
          const result = await execution.runExisting(source, (worker) =>
            settleSessionWorkerReceipt(
              () => worker.execute({ type: "session.pendingInputs.withdraw", input }),
              () => admitted,
              (facts) => readWithdrawalResult(facts, input),
              "Pending input withdrawal has no confirmed native completion and commit receipt",
            ),
          );
          if (result === undefined && "inputIds" in input) {
            throw new Error("Pending input withdrawal lost its existing database");
          }
          return result ?? false;
        },
        (admission, retained, facts) => {
          if (!isRecord(facts) || readWithdrawalResult(facts.publication, input) === undefined) {
            throw new Error("Pending input withdrawal commit omitted its exact receipt");
          }
          admitted = { admission, retained };
        },
        undefined,
        undefined,
        undefined,
        (request) => {
          const facts = isRecord(request) ? request.publication : undefined;
          if (
            !("inputIds" in input) ||
            !isRecord(facts) ||
            facts.kind !== "pending-input-withdrawal-candidates"
          ) {
            return;
          }
          if (!Array.isArray(facts.inputIds)) {
            throw new Error("Pending input withdrawal omitted its candidates");
          }
          const owned = facts.inputIds.filter(
            (id): id is string =>
              typeof id === "string" &&
              hasRegisteredSessionPendingInputOwner(identity.canonicalPath, {
                input_id: id,
                session_key: input.sessionKey,
                session_id: input.sessionId,
              }),
          );
          if (owned.length) {
            throw new PendingInputOwnedError(owned);
          }
        },
      );
    } catch (error) {
      if (error instanceof PendingInputOwnedError) {
        return { kind: "active" as const, inputIds: error.inputIds };
      }
      throw error;
    }
  };
  return writeAdmission
    ? runOpenClawAgentWriteAdmission(toDatabaseOptions(writeAdmission), withdraw, true)
    : withdraw();
}

export async function resolveRecordingDelivery(
  chat: ChatRef,
  sessionId: string,
  runId: string,
  close: boolean | "retained",
  assertCurrent: () => void,
) {
  const outcome = await withdrawSessionPendingInputs(
    { ...chat, sessionId },
    { recordingKey: runId + ":user", close },
    assertCurrent,
  );
  assertCurrent();
  return typeof outcome === "string" ? outcome : "local-only";
}

export async function discardSessionPendingInput(
  scope: WithdrawalScope,
  runId: string,
  assertCurrent: () => void,
  pointRead?: true,
): Promise<boolean> {
  return (await withdrawSessionPendingInputs(scope, { runId }, assertCurrent, pointRead)) === true;
}

export async function dismissRetiredSessionPendingInputs(
  scope: WithdrawalScope,
  inputIds: readonly string[],
  assertCurrent: () => void,
  audience?: import("./session-pending-input-audience.js").PendingInputAudience,
): Promise<RetiredPendingInputDismissalOutcome> {
  const result = await withdrawSessionPendingInputs(scope, { inputIds, audience }, assertCurrent);
  if (typeof result !== "object") {
    throw new Error("Retired input withdrawal returned a queued-input result");
  }
  return result;
}

export async function listOrphanedSessionPendingInputTargets(
  scope: Omit<WithdrawalScope, "sessionKey" | "sessionId">,
) {
  const captured = {
    ...scope,
    sessionKey: "",
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  };
  const target = await captureSessionStoreReadTarget(
    captured,
    "Orphaned input discovery changed its captured database owner",
  );
  const resolved = await prepareSqliteScope(captured);
  const { options, identity, source, assertReadCurrent } = await target.resolve(resolved);
  if (!identity.key.startsWith("file:")) {
    return [];
  }
  const targets = await withSessionHistoryWorkerDatabase(options, (owner) =>
    owner.readPendingInputOrphans({
      env: captured.env,
      source,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    }),
  );
  assertReadCurrent();
  return targets;
}
