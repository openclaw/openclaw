import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { ContinuationEffectBlockedError } from "../../state/continuation-effect-blocked-error.js";
import { hasContinuationRouteBlock } from "../../state/continuation-route-block.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptAppendRefusal,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  transcriptWriteScopeIsCurrent,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import {
  assertOwnedTranscriptWriteCommit,
  SessionTranscriptWriterClaimReboundError,
} from "./transcript-write-context.js";
import type { InternalSessionEntry } from "./types.js";

export function assertNonMessageTranscriptEvent(event: TranscriptEvent): void {
  if (isRecord(event) && "type" in event && event.type === "message") {
    throw new Error(
      "appendTranscriptEvent cannot write message transcript records; use appendTranscriptMessage instead.",
    );
  }
}

export function resolveTranscriptAppendRefusal(
  entry: InternalSessionEntry | undefined,
  resolved: ResolvedTranscriptScope,
  scope: SessionTranscriptWriteScope,
): TranscriptAppendRefusal | undefined {
  if (transcriptWriteScopeIsCurrent(entry, resolved.sessionId, scope)) {
    return undefined;
  }
  const identity = {
    agentIdHash: redactIdentifier(resolved.agentId),
    expectedSessionIdHash: redactIdentifier(resolved.sessionId),
    sessionKeyHash: redactIdentifier(resolved.sessionKey),
  };
  if (!entry) {
    return { ...identity, code: "session-entry-missing" };
  }
  return {
    ...identity,
    actualSessionIdHash: redactIdentifier(entry.sessionId),
    code: "session-rebound",
  };
}

export function assertLockedTranscriptWriteAllowed(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  scope: SessionTranscriptWriteScope,
): Pick<InternalSessionEntry, "sessionId" | "lifecycleRevision"> | undefined {
  assertSessionTranscriptHot(database.db, resolved.sessionId);
  const fencedScope = {
    ...scope,
    sessionId: resolved.sessionId,
    sessionKey: resolved.sessionKey,
  };
  assertOwnedTranscriptWriteCommit(fencedScope);
  assertTranscriptContinuationWriteAllowed(database, resolved, fencedScope);
  if (
    fencedScope.expectedLifecycleRevision === undefined &&
    fencedScope.expectedWriterRunId === undefined &&
    fencedScope.expectedOwner === undefined
  ) {
    return undefined;
  }
  const fresh = readSessionEntryRow(database, resolved.sessionKey, "list");
  const refusal = resolveTranscriptAppendRefusal(fresh?.entry, resolved, fencedScope);
  if (refusal) {
    throw new SessionTranscriptWriterClaimReboundError(refusal);
  }
  return fresh?.entry;
}

function missingContinuationContext(): ContinuationEffectBlockedError {
  return new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
}

/** Session manager writes must say which turn they belong to before a worker accepts them. */
export function assertTranscriptContinuationTurnStateSupplied(
  scope: Pick<SessionTranscriptWriteScope, "continuationTurnState">,
): void {
  const state = scope.continuationTurnState;
  if (
    state?.kind !== "no-active-turn" &&
    !(state?.kind === "active-turn" && state.turnRunId.trim())
  ) {
    throw missingContinuationContext();
  }
}

/** Runs in the transaction that writes the transcript, so no adoption can land in between. */
export function assertTranscriptContinuationWriteAllowed(
  database: OpenClawAgentDatabase,
  resolved: Pick<ResolvedTranscriptScope, "agentId" | "sessionKey">,
  scope: Pick<SessionTranscriptWriteScope, "agentId" | "continuationTurnState" | "sessionKey">,
): void {
  const state = scope.continuationTurnState;
  // Adoption is only ever recorded in a SQLite agent store.
  if (!state || isPostgresSqlConnection(database.db)) {
    return;
  }
  if (!database.db.isTransaction) {
    throw new Error("Transcript continuation check requires the owning write transaction");
  }
  if (state.kind === "active-turn") {
    const fenced = database.db
      .prepare("SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?")
      .get(state.turnRunId);
    if (fenced) {
      throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
    }
    return;
  }
  if (
    hasContinuationRouteBlock(database.db, {
      agentId: scope.agentId ?? resolved.agentId,
      sessionKey: scope.sessionKey ?? resolved.sessionKey,
    })
  ) {
    throw missingContinuationContext();
  }
}
