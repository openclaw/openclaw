import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { runOpenClawAgentGroupedWrite } from "../../state/openclaw-agent-write-admission.js";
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

type GroupMember = Omit<SessionTurnGroupRequest<unknown>, "runAlone"> & {
  alone?: true;
  settle?: () => SessionTurnCommitted["result"];
};

export function commitSessionTurnInGroup<Result>(
  database: GroupDatabase,
  { runAlone, ...request }: SessionTurnGroupRequest<Result>,
): Promise<Result | SessionTurnCommitted["result"]> {
  const inCallerContext = AsyncLocalStorage.snapshot();
  const member: GroupMember = {
    ...request,
    assertCurrent: () => inCallerContext(request.assertCurrent),
    assertOwnerCurrent: () => inCallerContext(request.assertOwnerCurrent),
    acceptOwnerValidation: (validation) =>
      inCallerContext(() => request.acceptOwnerValidation(validation)),
    publish: (candidate) => inCallerContext(() => request.publish(candidate)),
  };
  return runOpenClawAgentGroupedWrite(database, member, async (following) => {
    if (!member.settle && !member.alone) {
      const members = takeIndependentTurns(member, following);
      if (members.length > 1) {
        await commitGroup(database, members);
      }
    }
    return member.settle ? member.settle() : runAlone();
  });
}

function takeIndependentTurns(
  leader: GroupMember,
  following: Iterable<GroupMember>,
): GroupMember[] {
  const written = new Set<string>();
  const observed = new Set<string>();
  const members: GroupMember[] = [];
  const join = (member: GroupMember): boolean => {
    const { plan, alone } = member;
    const writes = [plan.sessionKey, plan.options.expectedSessionId];
    const reads = (plan.ownerSources ?? []).flatMap(({ sessionKey, transcript }) =>
      transcript ? [sessionKey, transcript.sessionId] : [sessionKey],
    );
    if (
      alone ||
      writes.some((id) => written.has(id) || observed.has(id)) ||
      reads.some((id) => written.has(id))
    ) {
      return false;
    }
    writes.forEach((id) => written.add(id));
    reads.forEach((id) => observed.add(id));
    return members.push(member) < MAX_GROUP_TURNS;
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
    member.assertOwnerCurrent();
    return true;
  } catch {
    return false;
  }
}

function refuse(member: GroupMember, error: unknown): void {
  member.settle = () => {
    throw error;
  };
}

async function commitGroup(database: GroupDatabase, members: GroupMember[]): Promise<void> {
  const { execution, plan } = members[0]!;
  let admitted: GroupMember[] = [];
  let acknowledged = false;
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
            member.settle = () => turn.result;
          } catch (error) {
            refuse(member, error);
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
  } catch (error) {
    if (acknowledged || hasSqliteWorkerOutcomeUnknown(error)) {
      admitted.forEach((member) => refuse(member, error));
    }
  }
  for (const member of members) {
    if (!member.settle) {
      member.alone = true;
    }
  }
}
