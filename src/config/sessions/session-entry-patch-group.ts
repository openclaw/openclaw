import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-contract.js";
import { publishCommittedSessionIdentity } from "./session-accessor.sqlite-identity.js";
import {
  runGroupedSqliteSessionWrite,
  type ResolvedSqliteReadScope,
} from "./session-accessor.sqlite-scope.js";
import type { SqliteSessionWriteOperation } from "./session-accessor.sqlite-write-operation.js";
import {
  runSessionEntryWorkerOperation,
  tryResolveResidentNoopSessionEntryPatch,
} from "./session-entry-patch.js";
import type {
  SessionEntryPatchCommitObserver,
  SessionEntryPatchGroupCommitted,
  SessionEntryPatchGuard,
  SessionEntryPatchReduction,
} from "./session-entry-patch.types.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const MAX_GROUP_PATCHES = 8;

type GroupDatabase = OpenClawAgentDatabaseOptions & { path: string };

export type SessionEntryPatchGroupOutcome = {
  entry: Readonly<SessionEntry> | null;
  writtenSource?: AgentDatabaseExecutionFileIdentity;
};

type SessionEntryPatchGroupRequest = {
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">;
  database: GroupDatabase;
  databaseIdentity?: string;
  expectedCreationIdentity?: DatabasePathIdentity;
  agentId: string;
  operationLabel: SqliteSessionWriteOperation;
  caller?: Error;
  reentrant?: boolean;
  reduction: SessionEntryPatchReduction;
  assertCurrent: () => void;
  assertCommitAllowed?: () => void;
  shouldCommit?: () => boolean;
  guard?: SessionEntryPatchGuard;
  onCommitted?: SessionEntryPatchCommitObserver;
  onCommittedSource?: (source: CapturedSessionEntryReadSource, entry: SessionEntry) => void;
  runAlone: () => Promise<SessionEntryPatchGroupOutcome>;
};

type GroupMember = Omit<
  SessionEntryPatchGroupRequest,
  "scope" | "operationLabel" | "caller" | "reentrant" | "runAlone"
> & {
  alone?: true;
  settle?: () => SessionEntryPatchGroupOutcome;
};

export function commitSessionEntryPatchInGroup({
  scope,
  operationLabel,
  caller,
  reentrant,
  runAlone,
  ...request
}: SessionEntryPatchGroupRequest): Promise<SessionEntryPatchGroupOutcome> {
  const inCallerContext = AsyncLocalStorage.snapshot();
  const assertCommitAllowed = request.assertCommitAllowed;
  const shouldCommit = request.shouldCommit;
  const guard = request.guard;
  const guardAssertCurrent = guard?.assertCurrent;
  const guardAssertMutationAllowed = guard?.assertMutationAllowed;
  const onCommitted = request.onCommitted;
  const onCommittedSource = request.onCommittedSource;
  const member: GroupMember = {
    ...request,
    assertCurrent: () => inCallerContext(request.assertCurrent),
    assertCommitAllowed: assertCommitAllowed
      ? () => inCallerContext(assertCommitAllowed)
      : undefined,
    shouldCommit: shouldCommit ? () => inCallerContext(shouldCommit) : undefined,
    guard: guard
      ? {
          ...guard,
          assertCurrent: guardAssertCurrent ? () => inCallerContext(guardAssertCurrent) : undefined,
          assertMutationAllowed: guardAssertMutationAllowed
            ? () => inCallerContext(guardAssertMutationAllowed)
            : undefined,
        }
      : undefined,
    onCommitted: onCommitted
      ? (entry, transcriptPredicate, lifecycleEffects) =>
          inCallerContext(() => onCommitted(entry, transcriptPredicate, lifecycleEffects))
      : undefined,
    onCommittedSource: onCommittedSource
      ? (source, entry) => inCallerContext(() => onCommittedSource(source, entry))
      : undefined,
  };
  return runGroupedSqliteSessionWrite(
    scope,
    member,
    async (following) => {
      if (!member.settle && !member.alone) {
        const members = takeIndependentPatches(member, following);
        if (members.length > 1) {
          await commitGroup(members);
        }
      }
      return member.settle ? member.settle() : runAlone();
    },
    operationLabel,
    {
      groupKind: "session-entry-patch",
      caller: "session-entry.patch.group",
      diagnostics: { caller },
      reentrant,
    },
  );
}

function collectReductionWriteKeys(reduction: SessionEntryPatchReduction): string[] {
  const keys = new Set<string>(collectSessionEntryLookupKeys(reduction.sessionKey));
  if (reduction.selection.kind === "entry") {
    for (const key of collectSessionEntryLookupKeys(reduction.selection.sessionKey)) {
      keys.add(key);
    }
  } else {
    for (const targetKey of [
      reduction.selection.target.canonicalKey,
      ...reduction.selection.target.storeKeys,
    ]) {
      for (const key of collectSessionEntryLookupKeys(targetKey)) {
        keys.add(key);
      }
    }
  }
  if (reduction.conversation) {
    keys.add(`conversation:${reduction.conversation.conversationRef}`);
  }
  return [...keys];
}

function takeIndependentPatches(
  leader: GroupMember,
  following: Iterable<GroupMember>,
): GroupMember[] {
  const written = new Set<string>();
  const members: GroupMember[] = [];
  const join = (member: GroupMember): boolean => {
    if (
      member.alone ||
      member.agentId !== leader.agentId ||
      member.databaseIdentity !== leader.databaseIdentity ||
      member.expectedCreationIdentity?.key !== leader.expectedCreationIdentity?.key
    ) {
      return false;
    }
    const writes = collectReductionWriteKeys(member.reduction);
    if (writes.some((key) => written.has(key))) {
      return false;
    }
    writes.forEach((key) => written.add(key));
    return members.push(member) < MAX_GROUP_PATCHES;
  };
  if (join(leader)) {
    for (const member of following) {
      if (!join(member)) {
        break;
      }
    }
  }
  return members;
}

function isCurrent(member: GroupMember): boolean {
  try {
    member.assertCurrent();
    member.guard?.assertCurrent?.();
    member.assertCommitAllowed?.();
    member.guard?.assertMutationAllowed?.();
    return member.shouldCommit?.() !== false;
  } catch {
    return false;
  }
}

function refuse(member: GroupMember, error: unknown): void {
  member.settle = () => {
    throw error;
  };
}

async function commitGroup(members: GroupMember[]): Promise<void> {
  const leader = members[0]!;
  let admitted: GroupMember[] = [];
  let acknowledged = false;
  try {
    await runSessionEntryWorkerOperation<SessionEntryPatchGroupCommitted, true>({
      database: leader.database,
      databaseIdentity: leader.databaseIdentity,
      expectedCreationIdentity: leader.expectedCreationIdentity,
      agentId: leader.agentId,
      candidateKind: "session-entry-patch-group",
      assertCurrent() {
        for (const member of admitted) {
          member.assertCurrent();
          member.guard?.assertCurrent?.();
        }
      },
      assertPrepared() {
        for (const member of admitted) {
          member.guard?.assertCurrent?.();
        }
      },
      onTransactionFacts(value) {
        if (value === undefined) {
          for (const member of admitted) {
            if (member.shouldCommit?.() === false) {
              throw new Error("Session entry patch group member was cancelled before mutation");
            }
          }
          return true;
        }
        if (isRecord(value) && value.kind === "session-entry-patch-group-validated") {
          for (const member of admitted) {
            member.assertCurrent();
            member.guard?.assertCurrent?.();
            member.assertCommitAllowed?.();
            member.guard?.assertMutationAllowed?.();
          }
          return true;
        }
        return false;
      },
      assertCandidate(candidate) {
        for (const [index, member] of admitted.entries()) {
          const patch = candidate.patches[index]!;
          if (patch.entry !== null) {
            member.assertCurrent();
            member.assertCommitAllowed?.();
            member.guard?.assertCurrent?.();
            member.guard?.assertMutationAllowed?.();
          }
        }
      },
      async run(worker, commit, identity) {
        const prefix: GroupMember[] = [];
        for (const member of members) {
          if (!isCurrent(member)) {
            break;
          }
          prefix.push(member);
        }
        admitted = [];
        for (const member of prefix) {
          try {
            const fastPath = tryResolveResidentNoopSessionEntryPatch({
              identity,
              reduction: member.reduction,
              assertCurrent: member.assertCurrent,
              assertCommitAllowed: member.assertCommitAllowed,
              shouldCommit: member.shouldCommit,
              guard: member.guard,
              hasObservers: Boolean(member.onCommitted || member.onCommittedSource),
            });
            if (fastPath.resolved) {
              member.settle = () => ({ entry: fastPath.entry });
              continue;
            }
          } catch {
            break;
          }
          admitted.push(member);
        }
        if (admitted.length < 2) {
          admitted = [];
          return true;
        }
        return commit(() =>
          worker.execute({
            type: "session.entry.patch.commitGroup",
            input: { patches: admitted.map((member) => member.reduction) },
          }),
        );
      },
      onAcknowledged(committed, fileIdentity) {
        acknowledged = true;
        for (const [index, member] of admitted.entries()) {
          const patch = committed.patches[index]!;
          if (patch.applied && patch.entry && patch.published) {
            try {
              member.onCommittedSource?.(
                {
                  agentId: member.database.agentId,
                  path: member.database.path,
                  databaseIdentity: fileIdentity.physicalIdentity,
                  databaseBirthtime: fileIdentity.birthtime,
                },
                patch.entry,
              );
            } catch (error) {
              refuse(member, error);
            }
          }
        }
      },
      onCommitted(committed, published, identity, _context, fileIdentity) {
        try {
          for (const [index, member] of admitted.entries()) {
            if (member.settle) {
              continue;
            }
            const patch = committed.patches[index]!;
            try {
              if (patch.applied && patch.entry) {
                if (patch.lifecycleEffects) {
                  member.onCommitted?.(
                    patch.entry,
                    patch.transcriptPredicate,
                    patch.lifecycleEffects,
                  );
                } else if (patch.transcriptPredicate) {
                  member.onCommitted?.(patch.entry, patch.transcriptPredicate);
                } else {
                  member.onCommitted?.(patch.entry);
                }
              }
              member.settle = () => ({
                entry: patch.entry ?? null,
                writtenSource: patch.published ? fileIdentity : undefined,
              });
            } catch (error) {
              refuse(member, error);
            }
          }
        } finally {
          if (published) {
            publishCommittedSessionIdentity(
              leader.agentId,
              identity,
              published.previous,
              published.current,
              published.prepared,
            );
          }
        }
        return true;
      },
    });
  } catch (error) {
    if (acknowledged || hasSqliteWorkerOutcomeUnknown(error)) {
      admitted.forEach((member) => {
        if (!member.settle) {
          refuse(member, error);
        }
      });
    }
  }
  for (const member of members) {
    if (!member.settle) {
      member.alone = true;
    }
  }
}
