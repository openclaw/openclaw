import { isDeepStrictEqual } from "node:util";
import type { Transferable } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseScopedWriteToken,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { bindSqliteWorkerDatabase } from "../../infra/sqlite-worker-binding.js";
import type {
  SqliteWorkerBackend,
  SqliteWorkerOperations,
} from "../../infra/sqlite-worker-contract.js";
import { deferSqliteWorkerCommitReceipt } from "../../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { createSqliteWorkerTransferOwner } from "../../infra/sqlite-worker-transfer.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseAdmissionRestriction } from "../../state/openclaw-agent-execution-domain.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import {
  applySessionEntryPatchInDatabase,
  writeSessionEntryPatchInDatabase,
} from "./session-accessor.sqlite-entry-mutation.js";
import {
  normalizeLifecycleTarget,
  readLifecycleTargetSnapshot,
  readSessionEntrySelectionSnapshot,
} from "./session-accessor.sqlite-entry-store.js";
import {
  boundSessionEntryReplacementPublication,
  prepareSessionEntryReplacementPublication,
} from "./session-accessor.sqlite-replacement-publication.js";
import { prepareSessionActorEntryPatch } from "./session-actor-entry-publication.worker.js";
import { assertCanonicalSqliteSessionKeysCurrent } from "./session-canonical-key.js";
import { readSessionEntryPatchPredicate } from "./session-entry-patch-guard.js";
import {
  projectSessionEntryPatch,
  type SessionEntryPatchWriteIntent,
} from "./session-entry-patch-operation.js";
import type {
  SessionEntryPatchCommit,
  SessionEntryPatchCommitted,
  SessionEntryPatchGroupCommitted,
  SessionEntryPatchReceipt,
  SessionEntryPatchReduction,
  SessionEntryPatchSelection,
} from "./session-entry-patch.types.js";
import { sealSessionEntryPublicationSource } from "./session-entry-publication-source.js";
import { assertCapturedSessionEntryReadSource } from "./session-entry-read-source.js";
import type { SessionEntryWritePostimages } from "./session-entry-write-postimage.js";
import { readSessionPendingInputAuthorityFactsInTransaction } from "./session-pending-input-authority.kernel.js";
import { readSessionSourceValidation } from "./session-source-predicate.worker.js";
import { readStagedSessionTranscriptAuthority } from "./session-transcript-authority.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionWorkerDatabaseBinding = {
  database: EngineConnection;
  databasePath: string;
  admit(
    stage: "prepare" | "transaction" | "commit",
    restriction?: AgentDatabaseAdmissionRestriction,
    transferList?: Transferable[],
  ): void;
};

export function bindSessionWorkerBackend<Operations extends SqliteWorkerOperations>(
  input: { agentId: string },
  bound: SessionWorkerDatabaseBinding,
  domain: string,
  createExecute: (
    context: AgentWorkerOperationContext,
    database: OpenClawAgentDatabase,
  ) => SqliteWorkerBackend<Operations>["execute"],
  owner = domain,
): SqliteWorkerBackend<Operations> {
  const options = {
    agentId: input.agentId,
    path: bound.databasePath,
    env: getSqliteWorkerStateContext().environment,
  };
  const database = getOpenClawAgentDatabaseIfOpen(options);
  if (!database || database.db !== bound.database || database.path !== bound.databasePath) {
    throw new Error(`${owner} lost its canonical database owner`);
  }
  const context = createSessionWorkerOperationContext(database, options, bound, domain);
  return bindSqliteWorkerDatabase<Operations>(database.db, {
    execute: createExecute(context, database),
  });
}

function createSessionWorkerOperationContext(
  database: OpenClawAgentDatabase,
  options: AgentWorkerOperationContext["options"],
  bound: Pick<SessionWorkerDatabaseBinding, "admit">,
  domain: string,
): AgentWorkerOperationContext {
  const native = database.db;
  const context: AgentWorkerOperationContext = {
    options,
    open: () => database,
    admit(stage, publication, transferList) {
      bound.admit(
        stage,
        (request, dispatch) => {
          if (!isRecord(request.facts)) {
            throw new Error(`${domain} admission omitted its database identity`);
          }
          dispatch({ ...request, facts: { ...request.facts, publication } });
        },
        transferList,
      );
    },
    writeTransaction(operationLabel, owner, write, diagnosticContext) {
      context.admit("transaction");
      return runOpenClawAgentWriteTransaction(
        (current) => {
          if (current.db !== native) {
            throw new Error(`${owner} lost its canonical database owner`);
          }
          return write(current);
        },
        options,
        { operationLabel, diagnosticContext },
      );
    },
  };
  return context;
}

export function readSessionEntryPatchSnapshot(
  database: OpenClawAgentDatabase,
  selection: SessionEntryPatchSelection,
  includeWindowFacts?: true,
) {
  let sessionKey: string | undefined;
  if (selection.kind === "entry") {
    sessionKey = selection.exact ? selection.sessionKey : selection.sessionKey.trim();
  } else {
    const target = normalizeLifecycleTarget(selection.target);
    if (target.storeKeys.length === 1) {
      sessionKey = target.canonicalKey;
    }
  }
  const actor =
    sessionKey === undefined ? undefined : prepareSessionActorEntryPatch(database, sessionKey);
  if (actor) {
    return [actor.snapshot()];
  }
  return selection.kind === "target"
    ? readLifecycleTargetSnapshot(database, selection.target, { includeWindowFacts })
    : readSessionEntrySelectionSnapshot(
        database,
        selection.sessionKey,
        selection.exact,
        includeWindowFacts,
      );
}

function executeSessionEntryPatchReduction(
  database: OpenClawAgentDatabase,
  input: SessionEntryPatchReduction,
  options: {
    consumePendingReset?: boolean;
    providerReviewMutation?: boolean;
    workerGuard?: { conversation?: SessionEntryPatchReduction["conversation"] };
    assertCommitAllowed?: () => void;
  },
  params?: {
    skipCanonicalKeyValidation?: boolean;
    onFreshSnapshot?: (fresh: ReturnType<typeof readSessionEntryPatchSnapshot>) => void;
  },
):
  | {
      matched: false;
    }
  | {
      matched: true;
      mutation: ReturnType<typeof writeSessionEntryPatchInDatabase>;
      lifecycleEffects?: SessionEntryPatchCommitted["lifecycleEffects"];
    } {
  if (input.validateCanonicalKeys && !params?.skipCanonicalKeyValidation) {
    assertCanonicalSqliteSessionKeysCurrent(database);
  }
  const fresh = readSessionEntryPatchSnapshot(database, input.selection, true);
  params?.onFreshSnapshot?.(fresh);
  const existing = fresh[0]?.entry;
  const writeBase = existing ?? input.fallbackEntry;
  if (!writeBase) {
    return { matched: false };
  }
  let lifecycleEffects: SessionEntryPatchCommitted["lifecycleEffects"];
  const writeIntent: SessionEntryPatchWriteIntent = {};
  const next = projectSessionEntryPatch({
    ...input,
    writeIntent,
    existing,
    writeBase,
    operation: input.operation,
    onLifecycleProjection: (effects) => {
      lifecycleEffects = effects;
    },
  });
  const mutation = writeSessionEntryPatchInDatabase(database, {
    ...writeIntent,
    sessionKey: input.sessionKey,
    fresh,
    writeBase,
    next,
    options,
  });
  return { matched: true, mutation, lifecycleEffects };
}

function encodeSessionEntryPatchDelta(
  result: Pick<SessionEntryPatchCommitted, "entry" | "entryDelta">,
  publication: SessionEntryReplacementPublication | undefined,
  sessionKey: string,
  base: SessionEntry | undefined,
  returnEntry: false | undefined,
): void {
  const entry = publication?.fullEntries?.get(sessionKey);
  if (!base || !entry || !publication) {
    return;
  }
  result.entryDelta = {
    sessionKey,
    values: Object.entries(entry).filter(
      ([key, value]) =>
        !Object.hasOwn(base, key) || !isDeepStrictEqual(value, Reflect.get(base, key)),
    ),
    removed: Object.keys(base).filter((key) => !Object.hasOwn(entry, key)),
    returnEntry: returnEntry !== false,
  };
  delete result.entry;
  publication.current.delete(sessionKey);
  const entries = new Map(publication.fullEntries);
  entries.delete(sessionKey);
  publication.fullEntries = entries;
  const actor = publication.actorPostimages?.get(sessionKey);
  if (actor) {
    publication.actorPostimages = new Map(publication.actorPostimages).set(sessionKey, {
      ...actor,
      entry: undefined,
    });
  }
}

export function commitSessionEntryPatch(
  input: SessionEntryPatchCommit | SessionEntryPatchReduction,
  { writeTransaction, admit }: AgentWorkerOperationContext,
): SessionEntryPatchReceipt {
  return writeTransaction(input.operationLabel, "Session patch", (database) => {
    const reuseEntry =
      input.retainedEntry &&
      input.retainedEntry.writeToken ===
        readSqliteDatabaseScopedWriteToken(database.db, input.retainedEntry.writeScopes);
    let previousEntry: SessionEntry | undefined;
    if (
      input.ensureIdentitySource &&
      (!("operation" in input) || input.operation.kind !== "ensure-identity")
    ) {
      throw new Error("Transaction-local entry authority requires a closed ensure");
    }
    if (input.ensureIdentitySource) {
      assertCapturedSessionEntryReadSource(input.ensureIdentitySource.source, database);
    }
    let authority:
      | ReturnType<typeof readSessionPendingInputAuthorityFactsInTransaction>
      | undefined;
    let result: SessionEntryPatchCommitted;
    const actorPatch = prepareSessionActorEntryPatch(database, input.sessionKey);
    const predicate = actorPatch
      ? actorPatch.readPredicate(input.shouldCommitIf)
      : readSessionEntryPatchPredicate(database, input.sessionKey, input.shouldCommitIf);
    if (!predicate.matches) {
      result = { kind: "session-entry-patch", entry: null, applied: false };
    } else {
      const options = {
        consumePendingReset: input.consumePendingReset,
        providerReviewMutation: input.providerReviewMutation,
        workerGuard: { conversation: input.conversation },
        assertCommitAllowed: () => {
          const validation = readSessionSourceValidation(database, input.sources);
          const { refusedSource } = validation;
          if (refusedSource) {
            result = { kind: "session-entry-patch", entry: null, applied: false, refusedSource };
            transferSessionEntryWorkerCandidate(database, admit, result);
            throw new Error("Session source refusal was not rejected");
          }
          admit("transaction", {
            kind: "session-entry-patch-validated",
            ...(authority ? { authority } : {}),
            sourceValidation: validation,
          });
        },
      };
      let mutation;
      let lifecycleEffects: SessionEntryPatchCommitted["lifecycleEffects"];
      if ("operation" in input) {
        const reduced = executeSessionEntryPatchReduction(database, input, options, {
          onFreshSnapshot(fresh) {
            if (input.ensureIdentitySource) {
              const target =
                input.selection.kind === "target"
                  ? input.selection.target
                  : {
                      canonicalKey: input.selection.sessionKey,
                      storeKeys: [input.selection.sessionKey],
                    };
              if (
                target.canonicalKey !== input.sessionKey ||
                ![target.canonicalKey, ...target.storeKeys].includes(
                  input.ensureIdentitySource.sessionKey,
                )
              ) {
                throw new Error("Entry ensure authority belongs to another session target");
              }
              const sourceKey = fresh[0]?.sessionKey ?? input.sessionKey;
              authority = readSessionPendingInputAuthorityFactsInTransaction(
                database,
                sourceKey,
                input.ensureIdentitySource.agentId,
                new Map([[sourceKey, fresh[0]?.entry]]),
              );
            }
            if (reuseEntry && fresh[0]?.sessionKey === input.sessionKey) {
              previousEntry = fresh[0]?.entry;
            }
          },
        });
        if (!reduced.matched) {
          result = {
            kind: "session-entry-patch",
            entry: null,
            applied: false,
          };
          return transferSessionEntryWorkerCandidate(database, admit, result);
        }
        mutation = reduced.mutation;
        lifecycleEffects = reduced.lifecycleEffects;
      } else {
        mutation = applySessionEntryPatchInDatabase(database, {
          ...input,
          readSnapshot: (current) => readSessionEntryPatchSnapshot(current, input.selection, true),
          options,
        });
        if (reuseEntry && input.prepared[0]?.sessionKey === input.sessionKey) {
          previousEntry = input.prepared[0].entry;
        }
      }
      const publication = mutation.identity
        ? prepareSessionEntryReplacementPublication(
            {
              ...mutation.identity,
              pendingArchiveRecovery: false,
              membershipInvalidatedKeys: [],
              maintenancePlans: [],
            },
            database,
            { captureFullFacts: true, postimages: mutation.postimages },
          )
        : undefined;
      if (publication && mutation.postimages) {
        actorPatch?.publish(mutation.postimages, publication);
      }
      result = buildSessionEntryPatchCommitted(input, mutation, lifecycleEffects, predicate, {
        publication,
      });
      encodeSessionEntryPatchDelta(
        result,
        publication,
        input.sessionKey,
        previousEntry,
        input.returnEntry,
      );
    }
    return transferSessionEntryWorkerCandidate(database, admit, result);
  });
}

function buildSessionEntryPatchCommitted(
  input: Pick<SessionEntryPatchReduction, "returnEntry">,
  mutation: { entry: SessionEntry; applied: boolean; identity?: unknown },
  lifecycleEffects: SessionEntryPatchCommitted["lifecycleEffects"],
  predicate: ReturnType<typeof readSessionEntryPatchPredicate>,
  extra?: { publication?: SessionEntryReplacementPublication; published?: true },
): SessionEntryPatchCommitted {
  return {
    kind: "session-entry-patch",
    ...(input.returnEntry === false ? {} : { entry: mutation.entry }),
    applied: mutation.applied,
    lifecycleEffects,
    ...(extra?.publication !== undefined ? { publication: extra.publication } : {}),
    ...(extra?.published ? { published: true as const } : {}),
    transcriptPredicate:
      mutation.entry.sessionId === predicate.transcriptPredicate?.sessionId
        ? predicate.transcriptPredicate
        : undefined,
  };
}

function collectMutationSessionIds(
  mutation: {
    entry: { sessionId: string };
    identity?: {
      previous?: ReadonlyMap<string, { sessionId: string } | undefined>;
      current?: ReadonlyMap<string, { sessionId: string } | undefined>;
    };
    postimages?: SessionEntryWritePostimages;
  },
  previousEntry?: { sessionId: string },
): string[] {
  const ids = new Set<string>([mutation.entry.sessionId]);
  if (previousEntry?.sessionId) {
    ids.add(previousEntry.sessionId);
  }
  for (const map of [mutation.identity?.previous, mutation.identity?.current]) {
    for (const entry of map?.values() ?? []) {
      if (entry?.sessionId) {
        ids.add(entry.sessionId);
      }
    }
  }
  for (const postimage of mutation.postimages?.values() ?? []) {
    ids.add(postimage.entry.sessionId);
    if (postimage.window?.session_id) {
      ids.add(postimage.window.session_id);
    }
  }
  return [...ids];
}

export function commitSessionEntryPatchGroup(
  { patches }: { patches: readonly SessionEntryPatchReduction[] },
  { writeTransaction, admit }: AgentWorkerOperationContext,
): SessionEntryPatchReceipt {
  return writeTransaction(
    "session-entry.patch.group",
    "Session patch group",
    (database) => {
      admit("transaction", { kind: "session-entry-patch-group-validated" });
      const previous = new Map<string, SessionEntry>();
      const current = new Map<string, SessionEntry>();
      const postimages: SessionEntryWritePostimages = new Map();
      const actorPublications: Array<{
        actorPatch: NonNullable<ReturnType<typeof prepareSessionActorEntryPatch>>;
        postimages: SessionEntryWritePostimages;
      }> = [];
      const previousEntries = new Map<number, SessionEntry>();
      const touchedSessionIds = new Set<string>();
      let validatedCanonicalKeys = false;
      const committedPatches = patches.map(
        (input, index): SessionEntryPatchGroupCommitted["patches"][number] =>
          withSqliteDatabaseWriteScope(
            database.db,
            collectSessionEntryLookupKeys(input.sessionKey),
            () => {
              const reuseEntry =
                input.retainedEntry &&
                input.retainedEntry.writeToken ===
                  readSqliteDatabaseScopedWriteToken(database.db, input.retainedEntry.writeScopes);
              const actorPatch = prepareSessionActorEntryPatch(database, input.sessionKey);
              const predicate = actorPatch
                ? actorPatch.readPredicate(input.shouldCommitIf)
                : readSessionEntryPatchPredicate(database, input.sessionKey, input.shouldCommitIf);
              if (!predicate.matches) {
                return { kind: "session-entry-patch", entry: null, applied: false };
              }
              const reduced = executeSessionEntryPatchReduction(
                database,
                input,
                {
                  consumePendingReset: input.consumePendingReset,
                  providerReviewMutation: input.providerReviewMutation,
                  workerGuard: { conversation: input.conversation },
                },
                {
                  skipCanonicalKeyValidation: validatedCanonicalKeys,
                  onFreshSnapshot(fresh) {
                    if (reuseEntry && fresh[0]?.sessionKey === input.sessionKey && fresh[0].entry) {
                      previousEntries.set(index, fresh[0].entry);
                    }
                  },
                },
              );
              if (input.validateCanonicalKeys) {
                validatedCanonicalKeys = true;
              }
              if (!reduced.matched) {
                return { kind: "session-entry-patch", entry: null, applied: false };
              }
              const { mutation, lifecycleEffects } = reduced;
              const patchSessionIds = collectMutationSessionIds(
                mutation,
                previousEntries.get(index),
              );
              if (patchSessionIds.some((sessionId) => touchedSessionIds.has(sessionId))) {
                throw new Error("Grouped session entry patches share a session window");
              }
              patchSessionIds.forEach((sessionId) => touchedSessionIds.add(sessionId));
              for (const [key, entry] of mutation.identity?.previous ?? []) {
                if (!previous.has(key)) {
                  previous.set(key, entry);
                }
              }
              for (const [key, entry] of mutation.identity?.current ?? []) {
                current.set(key, entry);
              }
              for (const [key, postimage] of mutation.postimages ?? []) {
                postimages.set(key, postimage);
              }
              if (actorPatch && mutation.postimages) {
                actorPublications.push({ actorPatch, postimages: mutation.postimages });
              }
              return buildSessionEntryPatchCommitted(
                input,
                mutation,
                lifecycleEffects,
                predicate,
                mutation.identity ? { published: true } : undefined,
              );
            },
          ),
      );
      const publication = current.size
        ? prepareSessionEntryReplacementPublication(
            {
              previous,
              current,
              pendingArchiveRecovery: false,
              membershipInvalidatedKeys: [],
              maintenancePlans: [],
            },
            database,
            { captureFullFacts: true, postimages },
          )
        : undefined;
      if (publication) {
        for (const { actorPatch, postimages: patchPostimages } of actorPublications) {
          actorPatch.publish(patchPostimages, publication);
        }
        for (const [index, patch] of committedPatches.entries()) {
          const input = patches[index]!;
          encodeSessionEntryPatchDelta(
            patch,
            publication,
            input.sessionKey,
            previousEntries.get(index),
            input.returnEntry,
          );
        }
      }
      const candidate: SessionEntryPatchGroupCommitted = {
        kind: "session-entry-patch-group",
        patches: committedPatches,
        publication,
      };
      return transferSessionEntryWorkerCandidate(database, admit, candidate);
    },
    { patches: patches.length },
  );
}

export function transferSessionEntryWorkerCandidate(
  database: OpenClawAgentDatabase,
  admit: AgentWorkerOperationContext["admit"],
  result: { kind: string; publication?: SessionEntryReplacementPublication },
): SessionEntryPatchReceipt;
export function transferSessionEntryWorkerCandidate<Receipt extends object>(
  database: OpenClawAgentDatabase,
  admit: AgentWorkerOperationContext["admit"],
  result: { kind: string; publication?: SessionEntryReplacementPublication },
  wrapReceipt: (receipt: SessionEntryPatchReceipt) => Receipt,
): Receipt;
export function transferSessionEntryWorkerCandidate<Receipt extends object>(
  database: OpenClawAgentDatabase,
  admit: AgentWorkerOperationContext["admit"],
  result: { kind: string; publication?: SessionEntryReplacementPublication },
  wrapReceipt?: (receipt: SessionEntryPatchReceipt) => Receipt,
): SessionEntryPatchReceipt | Receipt {
  const transfer = createSqliteWorkerTransferOwner();
  const transcriptPublication = readStagedSessionTranscriptAuthority(database);
  const candidate = transcriptPublication ? { ...result, transcriptPublication } : result;
  if (result.publication) {
    if (
      result.publication.source &&
      (result.publication.fullEntries || result.publication.actorPostimages?.size)
    ) {
      sealSessionEntryPublicationSource(result.publication.source);
    }
    boundSessionEntryReplacementPublication(result.publication, candidate);
  }
  const handle = transfer.start([{ kind: "patch", value: candidate }].values(), {
    kinds: ["patch"],
  });
  try {
    let frame = transfer.next(handle.id);
    let finalFrames;
    for (;;) {
      const next = transfer.next(handle.id);
      if (next.done) {
        finalFrames = [frame, next];
        break;
      }
      admit("transaction", {
        kind: "session-entry-patch-transfer",
        transfer: { handle, frames: [frame] },
      });
      frame = next;
    }
    const receipt: SessionEntryPatchReceipt = {
      kind: "session-entry-patch-committed",
      transferId: handle.id,
    };
    const publication = wrapReceipt ? wrapReceipt(receipt) : receipt;
    deferSqliteWorkerCommitReceipt(database.db, publication);
    admit("commit", { ...publication, transfer: { handle, frames: finalFrames } });
    return publication;
  } finally {
    transfer.cancel();
  }
}
