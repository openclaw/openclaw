import { classifyAgentRunTerminalOutcome } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import {
  isAgentEventLifecycleGenerationCurrent,
  registerAgentEventLifecycleRotationHandler,
} from "../../infra/agent-events.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import { SESSION_CREATE_SOURCE_TOOL } from "../../sessions/input-provenance.js";
import { captureSourcePolicy } from "../../sessions/source-policy.js";
import { AsyncContext } from "../../shared/async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  hasPendingInputConsumptionColumn,
  hasSessionPendingInputsSchema,
} from "../../state/openclaw-agent-pending-inputs-schema.js";
import { tableHasColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import { pointCollectedInputReceiptsAtEntry } from "./session-accessor.sqlite-pending-input-receipts.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { MAX_SESSION_ACTOR_COMPLETIONS } from "./session-actor-hydration.types.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";
import {
  readSessionActorTransactionState,
  writableSessionActorMap,
} from "./session-actor-transaction.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import {
  collectForeignLiveSessionPendingInputEntries,
  copySessionPendingInputWorkerFacts,
  hydratePendingInputWorkerOwner,
  publishConsumedSessionPendingInputSources,
  publishSessionPendingInputWorkerReceipt,
} from "./session-pending-input-live-owner.js";
import type {
  SessionPendingInputOwner,
  SessionPendingInputTransactionOwner,
} from "./session-pending-input-owner.types.js";
import {
  isFinalInputCompletion,
  parseSessionPendingInputMessage,
} from "./session-pending-input-value.js";
import type {
  SessionPendingInputCustodyRow,
  SessionPendingInputRow,
  SessionPendingInputWorkerFacts,
  SessionPendingInputWorkerReceipt,
  SessionPendingInputAppend,
  SessionInputCompletion,
} from "./session-pending-input.types.js";

type PendingInputDatabase = Pick<OpenClawAgentDatabase, "db" | "path">;

export type {
  SessionPendingInput,
  SessionPendingInputPage,
  SessionPendingInputRow,
  SessionPendingInputWorkerFacts,
  SessionPendingInputWorkerReceipt,
  SessionPendingInputAppend,
} from "./session-pending-input.types.js";

const workerCustody = new AsyncContext<{
  owner: SessionPendingInputTransactionOwner;
  assertCurrent(): void;
  consumed: Set<string>;
}>(Symbol.for("openclaw.sessionPendingInputWorkerCustody"));

export function captureSessionPendingInputWorkerCustody() {
  const owner = owners.current.getStore();
  if (!owner) {
    return undefined;
  }
  const relocation = owners.relocation.getStore();
  return {
    facts: copySessionPendingInputWorkerFacts(owner),
    ...(relocation?.owner === owner ? { relocation: relocation.sourceInputId } : {}),
    assertCurrent: (facts?: SessionPendingInputAuthorityFacts, assertSourceCurrent?: () => void) =>
      assertPendingInputOwnerCurrent(owner, facts, assertSourceCurrent),
    publish: publishSessionPendingInputWorkerReceipt.bind(null, owner),
  };
}

export function runWithSessionPendingInputWorkerCustody<T>(
  facts: SessionPendingInputWorkerFacts,
  relocation: string | undefined,
  assertCurrent: () => void,
  run: () => T,
): { value: T; receipt: SessionPendingInputWorkerReceipt } {
  const owner = hydratePendingInputWorkerOwner(facts, assertCurrent);
  const value = workerCustody.run({ owner, assertCurrent, consumed: new Set() }, () =>
    owners.current.run(owner, () =>
      relocation === undefined
        ? run()
        : owners.relocation.run({ owner, sourceInputId: relocation }, run),
    ),
  );
  return {
    value,
    receipt: {
      transcriptInputId: owner.transcriptInputId,
      consumedInputIds: (owner.sources ?? [owner])
        .filter((source) => source.consumed)
        .map((source) => source.inputId),
    },
  };
}

export function readSessionPendingInputWorkerReceipt(
  database: PendingInputDatabase,
): SessionPendingInputWorkerReceipt | undefined {
  const custody = workerCustody.getStore();
  if (!custody) {
    return undefined;
  }
  return {
    transcriptInputId:
      owners.transactionRelocations.get(database.db)?.get(custody.owner) ??
      custody.owner.transcriptInputId,
    consumedInputIds: [...custody.consumed],
  };
}

const owners = resolveGlobalSingleton(Symbol.for("openclaw.sessionPendingInputOwners"), () => ({
  live: new Map<string, SessionPendingInputOwner>(),
  current: new AsyncContext<SessionPendingInputTransactionOwner>(
    Symbol.for("openclaw.sessionPendingInputOwners.current"),
  ),
  relocation: new AsyncContext<{
    owner: SessionPendingInputTransactionOwner;
    sourceInputId: string;
  }>(Symbol.for("openclaw.sessionPendingInputOwners.relocation")),
  transactionRelocations: new WeakMap<
    EngineConnection,
    Map<SessionPendingInputTransactionOwner, string>
  >(),
}));

registerAgentEventLifecycleRotationHandler("session-pending-inputs", () => {
  const failures: unknown[] = [];
  for (const owner of owners.live.values()) {
    try {
      if (owner.preserveQueuedForRestart) {
        owner.relinquish();
      } else {
        owner.finish("cancelled", "reset");
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, "Failed to settle pending inputs");
  }
});

export function registerSessionPendingInputOwner(owner: SessionPendingInputOwner): void {
  if (owners.live.has(owner.inputId)) {
    throw new Error("Pending input already has a live owner");
  }
  owners.live.set(owner.inputId, owner);
}

export function releaseSessionPendingInputOwner(owner: SessionPendingInputOwner): void {
  if (owners.live.get(owner.inputId) === owner) {
    owners.live.delete(owner.inputId);
  }
  owner.assertCurrent = assertPendingInputOwnerActive.bind(undefined, owner);
  owner.assertReadCurrent = owner.assertCurrent;
  owner.preparePendingClaim = undefined;
  owner.assertMentionInvitationCurrent = undefined;
  owner.finish = () => {};
  owner.release = () => {};
  owner.relinquish = () => {};
  owner.authority = undefined;
  owner.promotedOwner = undefined;
}

export function assertRegisteredSessionPendingInputOwner(owner: SessionPendingInputOwner): void {
  if (owners.live.get(owner.inputId) !== owner) {
    throw new SessionPendingInputCustodyError("Pending input settlement lost its registered owner");
  }
}

function assertPendingInputOwnerActive(owner: SessionPendingInputTransactionOwner): void {
  if (
    owners.live.get(owner.inputId) !== owner ||
    owner.settling ||
    !isAgentEventLifecycleGenerationCurrent(owner.lifecycleGeneration)
  ) {
    throw new SessionPendingInputCustodyError(
      "Pending input ownership ended; submit a new turn to continue",
    );
  }
}

function assertPendingInputOwnerCurrent(
  owner: SessionPendingInputTransactionOwner,
  facts?: SessionPendingInputAuthorityFacts,
  assertSourceCurrent?: () => void,
): void {
  const worker = workerCustody.getStore();
  if (worker?.owner === owner) {
    worker.assertCurrent();
    return;
  }
  if (owner.sources) {
    for (const source of owner.sources) {
      assertPendingInputOwnerCurrent(source, facts, assertSourceCurrent);
    }
    return;
  }
  assertPendingInputOwnerActive(owner);
  if (owner.authority && assertSourceCurrent) {
    if (!facts) {
      throw new Error("Pending input worker omitted current session authority");
    }
    owner.authority.withPreparedCurrent(facts, owner.assertCurrent, assertSourceCurrent);
  } else {
    owner.assertCurrent();
  }
  if (!owner.consumed) {
    owner.assertMentionInvitationCurrent?.();
  }
}

export function assertSessionPendingInputLifetimeCurrent(
  owner: SessionPendingInputTransactionOwner,
): void {
  if (owner.sources) {
    for (const source of owner.sources) {
      assertSessionPendingInputLifetimeCurrent(source);
    }
    return;
  }
  assertPendingInputOwnerActive(owner);
  (owner.authority?.assertLifetimeCurrent ?? owner.assertCurrent)();
}

export function captureForeignLiveSessionPendingInputReader() {
  return collectForeignLiveSessionPendingInputEntries.bind(undefined, {
    readLiveOwners: () => owners.live.values(),
    currentOwner: owners.current.getStore(),
    assertActive: assertPendingInputOwnerActive,
  });
}

export function runWithSessionPendingInput<T>(owner: SessionPendingInputOwner, run: () => T): T {
  const enter = () => {
    assertPendingInputOwnerCurrent(owner);
    return owners.current.run(owner, run);
  };
  return owner.sessionActor ? runWithSessionActorStorage(owner.sessionActor, enter) : enter();
}

export function runWithSessionPendingInputPersistence<T>(
  owner: SessionPendingInputOwner,
  persist: () => T,
): T {
  const enter = () => owners.current.run(owner, persist);
  return owner.sessionActor ? runWithSessionActorStorage(owner.sessionActor, enter) : enter();
}

export function withSessionPendingInputRelocation<T>(
  sourceInputId: string,
  message: unknown,
  append: () => T,
): T {
  const owner = owners.current.getStore();
  const record = asOptionalRecord(message);
  const ownsSource = owner?.transcriptInputId === sourceInputId;
  const claimsOwner = record?.role === "user" && record.idempotencyKey === owner?.idempotencyKey;
  if (!owner || (!ownsSource && !claimsOwner)) {
    return append();
  }
  assertPendingInputOwnerCurrent(owner);
  if (!claimsOwner) {
    throw new Error("Pending input relocation does not match its admitted transcript entry");
  }
  return owners.relocation.run({ owner, sourceInputId }, append);
}

export function hasRegisteredSessionPendingInputOwner(
  databasePath: string,
  row: Pick<SessionPendingInputCustodyRow, "input_id" | "session_key" | "session_id"> &
    Partial<Pick<SessionPendingInputCustodyRow, "lifecycle_generation">>,
): boolean {
  const owner = owners.live.get(row.input_id);
  return (
    owner?.workerDatabasePath === databasePath &&
    owner.sessionId === row.session_id &&
    owner.sessionKey === row.session_key &&
    (row.lifecycle_generation === undefined ||
      owner.lifecycleGeneration === row.lifecycle_generation) &&
    (owner.settling || isAgentEventLifecycleGenerationCurrent(owner.lifecycleGeneration))
  );
}

export function projectLivePendingInputMedia(
  databasePath: string,
  row: SessionPendingInputRow,
): SessionPendingInputRow {
  const owner = owners.live.get(row.input_id);
  if (
    row.state !== "queued" ||
    !owner?.redeliveredMedia ||
    owner.consumed ||
    owner.messageJson !== row.message_json ||
    !hasRegisteredSessionPendingInputOwner(databasePath, row)
  ) {
    return row;
  }
  const message = parseSessionPendingInputMessage(row.message_json, owner.redeliveredMedia);
  return { ...row, message_json: JSON.stringify(message) };
}

export function listLiveSessionPendingInputs(
  databasePath: string,
  sessionKey: string,
  sessionId: string,
  queuedOnly = false,
): Pick<SessionPendingInputOwner, "inputId">[] {
  return [...owners.live.values()]
    .filter(
      (owner) =>
        owner.workerDatabasePath === databasePath &&
        owner.sessionKey === sessionKey &&
        owner.sessionId === sessionId &&
        (!queuedOnly || (!owner.consumed && !owner.settling)) &&
        (owner.settling || isAgentEventLifecycleGenerationCurrent(owner.lifecycleGeneration)),
    )
    .map((owner) => ({ inputId: owner.inputId }));
}

export function preserveSessionQueuedInputOwnersForRestart(inputIds: readonly string[]): void {
  for (const inputId of inputIds) {
    const owner = owners.live.get(inputId);
    if (owner && !owner.consumed && !owner.settling) {
      owner.preserveQueuedForRestart = true;
    }
  }
}

type SessionInputCompletionScope = Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey"> & {
  idempotencyKey: string;
};

export function readSessionInputCompletion(
  database: PendingInputDatabase,
  scope: SessionInputCompletionScope,
): SessionInputCompletion | undefined {
  const actor = readSessionActorTransactionState(database, scope);
  let row = actor?.completions.get(scope.idempotencyKey);
  if (!row && !actor?.completionsComplete) {
    row = executeSqliteQueryTakeFirstSync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("session_input_completions")
        .selectAll()
        .where("session_key", "=", scope.sessionKey)
        .where("session_id", "=", scope.sessionId)
        .where("idempotency_key", "=", scope.idempotencyKey),
    );
  }
  if (!row) {
    return undefined;
  }
  // SAFETY: only writeSessionInputCompletion writes this feature-owned table with typed terminal outcomes.
  const outcome = JSON.parse(row.outcome_json) as AgentRunTerminalOutcome;
  return { ...row, outcome };
}

export function writeSessionInputCompletion(
  database: PendingInputDatabase,
  scope: SessionInputCompletionScope & {
    runId: string;
    requestHash: string;
    lifecycleGeneration: string;
  },
  outcome: AgentRunTerminalOutcome,
): AgentRunTerminalOutcome {
  const retained = readSessionInputCompletion(database, scope);
  if (
    retained &&
    (retained.run_id !== scope.runId || retained.request_hash !== scope.requestHash)
  ) {
    throw new SessionPendingInputCustodyError("Input completion conflicts with the accepted input");
  }
  if (retained && isFinalInputCompletion(retained.outcome)) {
    return retained.outcome;
  }
  const completedAt = Date.now();
  const completionState = {
    outcome_json: JSON.stringify(outcome),
    succeeded: classifyAgentRunTerminalOutcome(outcome) === "success" ? 1 : 0,
    completed_at: completedAt,
  };
  executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .insertInto("session_input_completions")
      .values({
        session_key: scope.sessionKey,
        session_id: scope.sessionId,
        idempotency_key: scope.idempotencyKey,
        run_id: scope.runId,
        request_hash: scope.requestHash,
        ...completionState,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["session_id", "idempotency_key"])
          .doUpdateSet(completionState)
          .where("session_input_completions.succeeded", "=", 0),
      ),
  );
  const actor = readSessionActorTransactionState(database, scope);
  if (actor && (!retained || retained.succeeded === 0)) {
    actor.completions = writableSessionActorMap(actor.completions);
    actor.completions.set(scope.idempotencyKey, {
      session_key: scope.sessionKey,
      session_id: scope.sessionId,
      idempotency_key: scope.idempotencyKey,
      run_id: retained?.run_id ?? scope.runId,
      request_hash: retained?.request_hash ?? scope.requestHash,
      ...completionState,
    });
    if (actor.completions.size > MAX_SESSION_ACTOR_COMPLETIONS) {
      actor.completions.delete(actor.completions.keys().next().value!);
      actor.completionsComplete = false;
    }
  }
  if (isFinalInputCompletion(outcome) && !outcome.activeSteer) {
    executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .deleteFrom("session_pending_inputs")
        .where("session_key", "=", scope.sessionKey)
        .where("session_id", "=", scope.sessionId)
        .where("idempotency_key", "=", scope.idempotencyKey)
        .where("run_id", "=", scope.runId)
        .where("request_hash", "=", scope.requestHash)
        .where("lifecycle_generation", "=", scope.lifecycleGeneration)
        .where("consumed_event_id", "is", null),
    );
    const pending = actor?.pendingInputs.get(scope.idempotencyKey);
    if (
      pending &&
      pending.run_id === scope.runId &&
      pending.request_hash === scope.requestHash &&
      pending.lifecycle_generation === scope.lifecycleGeneration &&
      pending.consumed_event_id === null
    ) {
      if (actor) {
        actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
        actor.pendingInputs.delete(scope.idempotencyKey);
      }
    }
  }
  return outcome;
}

export function prepareCurrentSessionPendingInputDedupeRecovery(
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  runId: string,
) {
  const owner = owners.current.getStore();
  if (
    !owner ||
    owner.sources ||
    owner.dedupeRetryAvailable !== true ||
    owner.sessionId !== scope.sessionId ||
    owner.sessionKey !== scope.sessionKey ||
    owner.idempotencyKey !== `${runId}:user`
  ) {
    return undefined;
  }
  assertSessionPendingInputLifetimeCurrent(owner);
  return (): boolean => {
    assertPendingInputOwnerCurrent(owner);
    if (
      owners.current.getStore() !== owner ||
      owner.dedupeRetryAvailable !== true ||
      owner.consumed
    ) {
      return false;
    }
    owner.dedupeRetryAvailable = undefined;
    return true;
  };
}

function readSessionPendingInputKeyedRow(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
  mode: "body",
): SessionPendingInputRow | undefined;
function readSessionPendingInputKeyedRow(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
  mode: "custody",
): SessionPendingInputCustodyRow | undefined;
function readSessionPendingInputKeyedRow(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
  mode: "body" | "custody",
): SessionPendingInputRow | SessionPendingInputCustodyRow | undefined {
  if (!hasSessionPendingInputsSchema(database.db)) {
    return undefined;
  }
  const pending = getSessionKysely(database.db)
    .selectFrom("session_pending_inputs")
    .where("session_id", "=", scope.sessionId)
    .where("session_key", "=", scope.sessionKey)
    .where("idempotency_key", "=", idempotencyKey);
  const query =
    mode === "body"
      ? pending.selectAll()
      : pending
          .select([
            "accepted_at",
            "idempotency_key",
            "input_id",
            "lifecycle_generation",
            "request_hash",
            "run_id",
            "seq",
            "session_id",
            "session_key",
            "state",
          ])
          .select((eb) => [
            (hasPendingInputConsumptionColumn(database.db)
              ? eb.ref("consumed_event_id")
              : eb.val(null)
            ).as("consumed_event_id"),
            (tableHasColumn(database.db, "session_pending_inputs", "end_cause")
              ? eb.ref("end_cause")
              : eb.val(null)
            ).as("end_cause"),
          ]);
  return executeSqliteQueryTakeFirstSync(database.db, query);
}

export function readSessionPendingInputByKey(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
): SessionPendingInputRow | undefined {
  return readSessionPendingInputKeyedRow(database, scope, idempotencyKey, "body");
}

export function readSessionPendingInputCustodyByKey(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
): SessionPendingInputCustodyRow | undefined {
  const actor = readSessionActorTransactionState(database, scope);
  const resident = actor?.pendingInputs.get(idempotencyKey);
  if (resident) {
    return { ...resident };
  }
  return readSessionPendingInputKeyedRow(database, scope, idempotencyKey, "custody");
}

function resolveSessionPendingInputAppendOwner(
  database: PendingInputDatabase,
  scope: Pick<ResolvedTranscriptScope, "sessionId" | "sessionKey">,
  idempotencyKey: string,
  row:
    | Pick<
        SessionPendingInputCustodyRow,
        "input_id" | "consumed_event_id" | "state" | "lifecycle_generation"
      >
    | undefined,
) {
  const owner = owners.current.getStore();
  const ownsInput =
    owner?.idempotencyKey === idempotencyKey &&
    owner.workerDatabasePath ===
      (readOpenClawAgentDatabaseIdentity(database).canonicalPath || database.path) &&
    owner.sessionId === scope.sessionId &&
    owner.sessionKey === scope.sessionKey;
  if (!row && !ownsInput) {
    return undefined;
  }
  if (
    !owner ||
    !ownsInput ||
    (row &&
      (row.input_id !== owner.inputId ||
        row.consumed_event_id != null ||
        row.state !== "queued" ||
        row.lifecycle_generation !== owner.lifecycleGeneration))
  ) {
    throw new SessionPendingInputCustodyError(
      "Pending input cannot be appended outside its admitted turn",
    );
  }
  return owner;
}

export function hasSessionPendingInputAppend(
  database: PendingInputDatabase,
  scope: ResolvedTranscriptScope,
  message: unknown,
  residentPendingInputs?: ReadonlyMap<string, SessionPendingInputCustodyRow>,
): boolean {
  const record = asOptionalRecord(message);
  if (record?.role !== "user" || typeof record.idempotencyKey !== "string") {
    return false;
  }
  const idempotencyKey = record.idempotencyKey.trim();
  const owner = owners.current.getStore();
  if (owner?.sources) {
    return Boolean(resolveSessionPendingInputAppend(database, scope, message));
  }
  const row =
    residentPendingInputs?.get(idempotencyKey) ??
    readSessionPendingInputCustodyByKey(database, scope, idempotencyKey);
  const appendOwner = resolveSessionPendingInputAppendOwner(database, scope, idempotencyKey, row);
  if (!appendOwner) {
    return false;
  }
  if (row) {
    assertPendingInputOwnerCurrent(appendOwner);
  }
  return true;
}

export function resolveSessionPendingInputAppend(
  database: PendingInputDatabase,
  scope: ResolvedTranscriptScope,
  message: unknown,
): SessionPendingInputAppend | undefined {
  const record = asOptionalRecord(message);
  if (record?.role !== "user" || typeof record.idempotencyKey !== "string") {
    return undefined;
  }
  const idempotencyKey = record.idempotencyKey.trim();
  const row = readSessionPendingInputByKey(database, scope, idempotencyKey);
  const owner = resolveSessionPendingInputAppendOwner(database, scope, idempotencyKey, row);
  if (!owner) {
    return undefined;
  }
  const relocation = owners.relocation.getStore();
  const transactionRelocations = owners.transactionRelocations.get(database.db);
  const transcriptInputId = transactionRelocations?.get(owner) ?? owner.transcriptInputId;
  if (relocation?.owner === owner && relocation.sourceInputId !== transcriptInputId) {
    throw new Error("Pending input relocation does not match its admitted transcript entry");
  }
  const stageRelocation =
    relocation?.owner === owner
      ? (destinationInputId: string) => {
          let staged = owners.transactionRelocations.get(database.db);
          const hadPrevious = staged?.has(owner) ?? false;
          const previous = staged?.get(owner);
          if (
            !stageSqliteTransactionState(sqlPublicationAnchor(database.db), {
              stage: () => {
                staged ??= new Map();
                owners.transactionRelocations.set(database.db, staged);
                staged.set(owner, destinationInputId);
              },
              rollback: () => {
                if (hadPrevious && previous !== undefined) {
                  staged?.set(owner, previous);
                } else {
                  staged?.delete(owner);
                }
                if (staged?.size === 0) {
                  owners.transactionRelocations.delete(database.db);
                }
              },
              commit: () => {
                owner.transcriptInputId = destinationInputId;
                if (staged?.get(owner) === destinationInputId) {
                  staged.delete(owner);
                }
                if (staged?.size === 0) {
                  owners.transactionRelocations.delete(database.db);
                }
              },
            })
          ) {
            throw new Error("Pending input relocation requires a transcript write transaction");
          }
          if (owner.sources) {
            pointCollectedInputReceiptsAtEntry(
              database.db,
              { inputIds: owner.sources.map((source) => source.inputId), from: transcriptInputId },
              destinationInputId,
            );
          }
        }
      : undefined;
  const deferredChatRecovery = owner.deferredChatRecovery;
  const chatRecovery =
    deferredChatRecovery?.admittedSource && deferredChatRecovery.sourceRunId
      ? {
          runId: deferredChatRecovery.sourceRunId,
          originSourceJson: JSON.stringify(deferredChatRecovery.admittedSource),
          independentSessionOnly: false,
          deferredChatRecovery,
          sourcePolicy: deferredChatRecovery.sourcePolicy,
        }
      : undefined;
  if (owner.sources) {
    const acceptedByKey = new Map<string, SessionPendingInputRow>(
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .selectFrom("session_pending_inputs")
          .selectAll()
          .where("session_id", "=", scope.sessionId)
          .where("session_key", "=", scope.sessionKey)
          .where(
            "idempotency_key",
            "in",
            owner.sources.map((source) => source.idempotencyKey),
          ),
      ).rows.map((sourceRow) => [sourceRow.idempotency_key, sourceRow] as const),
    );
    const sources = owner.sources.map((source) => {
      const accepted = acceptedByKey.get(source.idempotencyKey);
      if (
        !accepted ||
        accepted.input_id !== source.inputId ||
        accepted.lifecycle_generation !== source.lifecycleGeneration ||
        accepted.message_json !== source.messageJson
      ) {
        throw new SessionPendingInputCustodyError(
          "Collected input custody changed before transcript promotion",
        );
      }
      return accepted;
    });
    const alreadyPromoted = sources.every(
      (source) => source.consumed_event_id === transcriptInputId,
    );
    if (!alreadyPromoted) {
      if (sources.some((source) => source.consumed_event_id != null || source.state !== "queued")) {
        throw new SessionPendingInputCustodyError(
          "Collected input custody ended before transcript promotion",
        );
      }
      assertPendingInputOwnerCurrent(owner);
    }
    return {
      inputId: transcriptInputId,
      message: parseSessionPendingInputMessage(owner.messageJson),
      alreadyPromoted,
      ...(!alreadyPromoted
        ? {
            requesterRecovery: chatRecovery,
            mentionInvitations: owner.sources.flatMap((source) =>
              source.mentionInvitation ? [source.mentionInvitation] : [],
            ),
          }
        : {}),
      sourceInputIds: sources.map((source) => source.input_id),
      ...(alreadyPromoted && stageRelocation ? { stageRelocation } : {}),
    };
  }
  if (row) {
    assertPendingInputOwnerCurrent(owner);
  }
  const input = parseSessionPendingInputMessage(
    row?.message_json ?? owner.messageJson,
    owner.redeliveredMedia,
  );
  delete asOptionalRecord(asOptionalRecord(input)?.originFacts)?.sourcePolicy;
  const sourceTool =
    input.provenance?.kind === "inter_session" ? input.provenance.sourceTool : undefined;
  const requesterRecovery =
    (row && chatRecovery) ||
    (row?.origin_source_json &&
    idempotencyKey === `${row.run_id}:user` &&
    (sourceTool === "subagent_settle"
      ? row.run_id.startsWith("announce:requester-settle:")
      : !input.provenance ||
        sourceTool === "sessions_send" ||
        sourceTool === SESSION_CREATE_SOURCE_TOOL)
      ? {
          runId: row.run_id,
          originSourceJson: row.origin_source_json,
          independentSessionOnly: sourceTool === "sessions_send",
          directAgentRequest: !input.provenance,
          sourcePolicy: captureSourcePolicy({}, input["__openclaw"]?.requesterOrigin),
        }
      : undefined);
  return {
    inputId: transcriptInputId,
    message: input,
    alreadyPromoted: !row,
    requesterRecovery,
    ...(row && owner.mentionInvitation ? { mentionInvitations: [owner.mentionInvitation] } : {}),
    ...(!row && stageRelocation ? { stageRelocation } : {}),
  };
}

export function consumeSessionPendingInput(
  database: PendingInputDatabase,
  pending: SessionPendingInputAppend,
): void {
  if (pending.alreadyPromoted) {
    return;
  }
  const owner = owners.current.getStore();
  const inputIds = new Set(pending.sourceInputIds ?? [pending.inputId]);
  const databasePath = readOpenClawAgentDatabaseIdentity(database).canonicalPath || database.path;
  const consumedOwners = (owner?.sources ?? (owner ? [owner] : [])).filter(
    (candidate) =>
      (owners.live.get(candidate.inputId) === candidate ||
        workerCustody.getStore()?.owner === owner) &&
      candidate.workerDatabasePath === databasePath &&
      inputIds.has(candidate.inputId),
  );
  if (pending.sourceInputIds) {
    pointCollectedInputReceiptsAtEntry(
      database.db,
      { inputIds: pending.sourceInputIds, from: null },
      pending.inputId,
    );
  } else {
    const deleted = executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .deleteFrom("session_pending_inputs")
        .where("input_id", "=", pending.inputId)
        .where("state", "=", "queued"),
    );
    if (deleted.numAffectedRows !== 1n) {
      return;
    }
  }
  const actor = readSessionActorTransactionState(database);
  if (actor) {
    for (const [key, row] of actor.pendingInputs) {
      if (!inputIds.has(row.input_id)) {
        continue;
      }
      actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
      actor.pendingInputs.delete(key);
    }
  }
  const worker = workerCustody.getStore();
  const newlyConsumed = consumedOwners.filter(
    (candidate) => !worker?.consumed.has(candidate.inputId),
  );
  stageSqliteTransactionState(sqlPublicationAnchor(database.db), {
    stage: () => {
      for (const consumedOwner of newlyConsumed) {
        worker?.consumed.add(consumedOwner.inputId);
      }
    },
    rollback: () => {
      for (const consumedOwner of newlyConsumed) {
        worker?.consumed.delete(consumedOwner.inputId);
      }
    },
    commit: () => publishConsumedSessionPendingInputSources(owner, consumedOwners),
  });
}

export function deleteSessionPendingInputs(
  database: PendingInputDatabase,
  sessionKey: string,
): void {
  if (hasSessionPendingInputsSchema(database.db)) {
    executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .deleteFrom("session_pending_inputs")
        .where("session_key", "=", sessionKey),
    );
  }
}
