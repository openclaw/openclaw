import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sqliteSessionIdWriteScope } from "../../infra/sqlite-database-admission.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import {
  settleTurnObjectScope,
  type registerSessionPatchEntry,
} from "../../infra/turn-object-census.js";
import { assertAgentSessionWriteAdmission } from "../../sessions/session-agent-work-admission.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-contract.js";
import { assertOpenClawAgentDatabaseExecutionBorrower } from "../../state/openclaw-agent-execution.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import { publishCommittedSessionIdentity } from "./session-accessor.sqlite-identity.js";
import {
  runGroupedSqliteSessionWrite,
  toDatabaseOptions,
  type ResolvedSqliteReadScope,
} from "./session-accessor.sqlite-scope.js";
import type { SqliteSessionWriteOperation } from "./session-accessor.sqlite-write-operation.js";
import {
  decodeAndRegisterSessionEntryPatchCandidate,
  runSessionEntryWorkerOperation,
  tryResolveResidentNoopSessionEntryPatch,
} from "./session-entry-patch.js";
import type {
  SessionEntryPatchCommitted,
  SessionEntryPatchGroupCommitted,
  SessionEntryPatchGuard,
  SessionEntryPatchReduction,
} from "./session-entry-patch.types.js";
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
  runAlone: () => Promise<SessionEntryPatchGroupOutcome>;
};

type GroupMember = Omit<
  SessionEntryPatchGroupRequest,
  "scope" | "operationLabel" | "caller" | "reentrant" | "runAlone"
> & {
  assertAdmitted: () => void;
  assertBorrower: (identity: AgentDatabaseExecutionFileIdentity) => void;
  decodeCandidate: (
    patch: Pick<SessionEntryPatchCommitted, "entry" | "entryDelta">,
    publication: SessionEntryReplacementPublication | undefined,
    retainedEntry: SessionEntry | undefined,
  ) => void;
  settleCensus: (outcome: "ok" | "error") => void;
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
  const databaseOptions = toDatabaseOptions(scope);
  const assertCommitAllowed = request.assertCommitAllowed;
  const shouldCommit = request.shouldCommit;
  const guard = request.guard;
  const guardAssertCurrent = guard?.assertCurrent;
  const guardAssertMutationAllowed = guard?.assertMutationAllowed;
  let standaloneCensus: ReturnType<typeof registerSessionPatchEntry>;
  const member: GroupMember = {
    ...request,
    assertAdmitted: () =>
      inCallerContext(() => assertAgentSessionWriteAdmission(databaseOptions, scope.agentId)),
    assertBorrower: (identity) =>
      inCallerContext(() =>
        assertOpenClawAgentDatabaseExecutionBorrower(request.database, identity),
      ),
    decodeCandidate: (patch, publication, retainedEntry) => {
      inCallerContext(() => {
        standaloneCensus = decodeAndRegisterSessionEntryPatchCandidate(
          patch,
          publication,
          retainedEntry,
          request.reduction.selection,
          standaloneCensus,
        );
      });
    },
    settleCensus: (outcome) => {
      inCallerContext(() => {
        settleTurnObjectScope(standaloneCensus, outcome);
        standaloneCensus = undefined;
      });
    },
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
      isSettled: (queued) => queued.settle !== undefined,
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

function sameExpectedCreationIdentity(
  left: DatabasePathIdentity | undefined,
  right: DatabasePathIdentity | undefined,
): boolean {
  return (
    left?.key === right?.key &&
    left?.canonicalPath === right?.canonicalPath &&
    left?.birthtime === right?.birthtime
  );
}

function matchesAdmittedFileIdentity(
  member: GroupMember,
  identity: AgentDatabaseExecutionFileIdentity,
): boolean {
  if (
    member.databaseIdentity !== undefined &&
    member.databaseIdentity !== identity.physicalIdentity
  ) {
    return false;
  }
  const expected = member.expectedCreationIdentity;
  if (!expected?.key.startsWith("file:")) {
    return true;
  }
  return (
    expected.key === `file:${identity.physicalIdentity}` &&
    (expected.birthtime === undefined || expected.birthtime === identity.birthtime)
  );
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
      member.database.path !== leader.database.path ||
      member.databaseIdentity !== leader.databaseIdentity ||
      !sameExpectedCreationIdentity(
        member.expectedCreationIdentity,
        leader.expectedCreationIdentity,
      )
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

function isCurrent(member: GroupMember, identity: AgentDatabaseExecutionFileIdentity): boolean {
  try {
    member.assertBorrower(identity);
    member.assertAdmitted();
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
  let attempted: GroupMember[] = [leader];
  let retainedEntries = new Map<number, SessionEntry>();
  let stagedOutcomes: Array<() => SessionEntryPatchGroupOutcome> = [];
  let acknowledged = false;
  try {
    await runSessionEntryWorkerOperation<SessionEntryPatchGroupCommitted, true>({
      database: leader.database,
      databaseIdentity: leader.databaseIdentity,
      expectedCreationIdentity: leader.expectedCreationIdentity,
      agentId: leader.agentId,
      candidateKind: "session-entry-patch-group",
      decodeCandidate(candidate) {
        for (const [index, patch] of candidate.patches.entries()) {
          admitted[index]!.decodeCandidate(
            patch,
            candidate.publication,
            retainedEntries.get(index),
          );
        }
      },
      assertCurrent() {
        for (const member of admitted) {
          member.assertAdmitted();
          member.assertCurrent();
          member.guard?.assertCurrent?.();
        }
      },
      assertPrepared() {
        for (const member of admitted) {
          member.assertAdmitted();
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
            member.assertAdmitted();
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
            member.assertAdmitted();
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
          if (!matchesAdmittedFileIdentity(member, identity) || !isCurrent(member, identity)) {
            break;
          }
          prefix.push(member);
        }
        admitted = [];
        retainedEntries = new Map();
        stagedOutcomes = [];
        const reductions: SessionEntryPatchReduction[] = [];
        for (const member of prefix) {
          try {
            const fastPath = tryResolveResidentNoopSessionEntryPatch({
              identity,
              reduction: member.reduction,
              assertCurrent: () => {
                member.assertAdmitted();
                member.assertCurrent();
              },
              assertCommitAllowed: member.assertCommitAllowed,
              shouldCommit: member.shouldCommit,
              guard: member.guard,
              hasObservers: false,
            });
            if (fastPath.resolved) {
              break;
            }
            const index = admitted.length;
            admitted.push(member);
            if (fastPath.retainedEntry && fastPath.resident) {
              retainedEntries.set(index, fastPath.retainedEntry);
              reductions.push({
                ...member.reduction,
                retainedEntry: {
                  writeToken: fastPath.resident.writeToken,
                  writeScopes: [
                    ...collectSessionEntryLookupKeys(member.reduction.sessionKey),
                    ...fastPath.resident.dependencySessionIds.map(sqliteSessionIdWriteScope),
                  ],
                },
              });
            } else {
              reductions.push(member.reduction);
            }
          } catch {
            break;
          }
        }
        if (admitted.length < 2) {
          admitted = [];
          return true;
        }
        attempted = admitted;
        return commit(() =>
          worker.execute({
            type: "session.entry.patch.commitGroup",
            input: { patches: reductions },
          }),
        );
      },
      onAcknowledged() {
        acknowledged = true;
      },
      onCommitted(committed, published, identity, _context, fileIdentity) {
        try {
          for (const [index, patch] of committed.patches.entries()) {
            stagedOutcomes[index] = () => ({
              entry: patch.entry ?? null,
              writtenSource: patch.published ? fileIdentity : undefined,
            });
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
    for (const [index, member] of admitted.entries()) {
      const outcome = stagedOutcomes[index];
      if (outcome) {
        member.settleCensus("ok");
        member.settle = outcome;
      }
    }
  } catch (error) {
    for (const member of admitted) {
      member.settleCensus("error");
    }
    if (acknowledged || hasSqliteWorkerOutcomeUnknown(error)) {
      admitted.forEach((member) => refuse(member, error));
    }
  }
  for (const member of attempted) {
    if (!member.settle) {
      member.alone = true;
    }
  }
}
