import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { holdsOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { publishCommittedSessionIdentity } from "./session-accessor.sqlite-identity.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import type {
  PreparedSessionSourceAuthority,
  SessionSourceValidation,
} from "./session-source-authority.js";
import type {
  SessionTurnCommitted,
  SessionTurnGroupCommitted,
  SessionTurnPlan,
} from "./session-turn.types.js";

const MAX_GROUP_TURNS = 8;

type GroupDatabase = OpenClawAgentDatabaseOptions & { path: string };

type SessionTurnGroupRequest<Result> = Pick<
  PreparedSessionSourceAuthority,
  "workspaceEvidence" | "readCustody"
> & {
  plan: SessionTurnPlan;
  execution: OpenClawAgentDatabaseExecution;
  assertCurrent: () => void;
  assertOwnerCurrent: () => void;
  acceptOwnerValidation: (validation: SessionSourceValidation) => void;
  publish: (candidate: SessionTurnCommitted) => void;
  runAlone: () => Promise<Result>;
};

type GroupMember = SessionTurnGroupRequest<void> & {
  complete: (candidate: SessionTurnCommitted) => void;
  fail: (error: unknown) => void;
};

type WaitingTurns = { waiting: GroupMember[]; pending: Map<string, Promise<unknown>> };

const waitingByDatabase = new Map<string, WaitingTurns>();

const databaseKey = (database: { path: string }, agentId: string) => `${agentId}\0${database.path}`;

/** Resolves once this chat's grouped turns are settled, so a later write keeps its place behind them. */
export async function settleGroupedSessionTurns(
  database: GroupDatabase,
  agentId: string,
  sessionKey: string,
): Promise<void> {
  // Grouped turns need the writer this caller already holds.
  if (holdsOpenClawAgentWriteAdmission(database)) {
    return;
  }
  await waitingByDatabase.get(databaseKey(database, agentId))?.pending.get(sessionKey);
}

export function commitSessionTurnInGroup<Result>(
  database: GroupDatabase,
  request: SessionTurnGroupRequest<Result | SessionTurnCommitted["result"]>,
): Promise<Result | SessionTurnCommitted["result"]> {
  const outcome = createDeferredCore<Result | SessionTurnCommitted["result"]>();
  const inCallerContext = AsyncLocalStorage.snapshot();
  const member: GroupMember = {
    ...request,
    assertCurrent: () => inCallerContext(request.assertCurrent),
    assertOwnerCurrent: () => inCallerContext(request.assertOwnerCurrent),
    acceptOwnerValidation: (validation) =>
      inCallerContext(() => request.acceptOwnerValidation(validation)),
    publish: (candidate) => inCallerContext(() => request.publish(candidate)),
    runAlone: () => inCallerContext(request.runAlone).then(outcome.resolve, outcome.reject),
    complete: (candidate) => outcome.resolve(candidate.result),
    fail: outcome.reject,
  };
  const key = databaseKey(database, request.plan.agentId);
  const { sessionKey } = request.plan;
  const current = waitingByDatabase.get(key);
  const turns = current ?? { waiting: [], pending: new Map<string, Promise<unknown>>() };
  turns.waiting.push(member);
  const settled = outcome.promise.then(
    () => undefined,
    () => undefined,
  );
  turns.pending.set(sessionKey, settled);
  void settled.then(() => {
    if (turns.pending.get(sessionKey) === settled) {
      turns.pending.delete(sessionKey);
    }
  });
  if (!current) {
    waitingByDatabase.set(key, turns);
    void runInDetachedAsyncContext(() => commitWaitingTurns(key, database, turns.waiting));
  }
  return outcome.promise;
}

async function commitWaitingTurns(
  key: string,
  database: GroupDatabase,
  waiting: GroupMember[],
): Promise<void> {
  while (waiting.length) {
    const members = takeIndependentTurns(waiting);
    await (members.length === 1 ? members[0]!.runAlone() : commitGroup(database, members));
  }
  waitingByDatabase.delete(key);
}

function takeIndependentTurns(waiting: GroupMember[]): GroupMember[] {
  const written = new Set<string>();
  const observed = new Set<string>();
  let count = 0;
  for (const { plan } of waiting.slice(0, MAX_GROUP_TURNS)) {
    const writes = [plan.sessionKey, plan.options.expectedSessionId];
    const reads = (plan.ownerSources ?? []).flatMap((source) => [
      source.sessionKey,
      ...(source.transcript ? [source.transcript.sessionId] : []),
    ]);
    if (
      writes.some((id) => written.has(id) || observed.has(id)) ||
      reads.some((id) => written.has(id))
    ) {
      break;
    }
    writes.forEach((id) => written.add(id));
    reads.forEach((id) => observed.add(id));
    count++;
  }
  return waiting.splice(0, count);
}

function isCurrent(member: GroupMember): boolean {
  try {
    member.assertCurrent();
    member.assertOwnerCurrent();
    return true;
  } catch {
    return false;
  }
}

async function commitGroup(database: GroupDatabase, members: GroupMember[]): Promise<void> {
  const { execution, plan } = members[0]!;
  let admitted: GroupMember[] = [];
  let acknowledged = false;
  const settlements: Array<() => void> = [];
  try {
    await runSessionEntryWorkerOperation<SessionTurnGroupCommitted, true>({
      database,
      agentId: plan.agentId,
      retainedExecution: execution,
      workspaceEvidence: members.flatMap((member) => member.workspaceEvidence ?? []),
      readCustody: members.flatMap((member) => member.readCustody ?? []),
      candidateKind: "session-turn-group",
      assertCurrent() {
        for (const member of admitted) {
          member.assertCurrent();
        }
      },
      assertCandidate() {
        for (const member of admitted) {
          member.assertOwnerCurrent();
        }
      },
      onTransactionFacts(facts) {
        if (!isRecord(facts) || facts.kind !== "session-turn-group-owners") {
          return false;
        }
        // SAFETY: The paired worker returns one validation per turn, in request order.
        const validations = facts.sourceValidations as SessionSourceValidation[];
        for (const [index, member] of admitted.entries()) {
          member.acceptOwnerValidation(validations[index]!);
        }
        return true;
      },
      async run(worker, commit) {
        admitted = members.filter(isCurrent);
        return (
          admitted.length === 0 ||
          commit(() =>
            worker.execute({
              type: "session.turn.commitGroup",
              input: { turns: admitted.map((member) => member.plan) },
            }),
          )
        );
      },
      onAcknowledged({ turns }) {
        acknowledged = true;
        for (const [index, member] of admitted.entries()) {
          const turn = turns[index]!;
          try {
            member.publish(turn);
            settlements.push(() => member.complete(turn));
          } catch (error) {
            settlements.push(() => member.fail(error));
          }
        }
      },
      onCommitted(_candidate, published, identity) {
        if (published) {
          publishCommittedSessionIdentity(
            plan.agentId,
            identity,
            published.previous,
            published.current,
            published.prepared,
          );
        }
        return true;
      },
    });
    settlements.forEach((settle) => settle());
  } catch (error) {
    if (acknowledged || hasSqliteWorkerOutcomeUnknown(error)) {
      admitted.forEach((member) => member.fail(error));
    } else {
      admitted = [];
    }
  }
  await Promise.all(
    members.filter((member) => !admitted.includes(member)).map((member) => member.runAlone()),
  );
}
