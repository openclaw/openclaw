import {
  runWithSessionPendingInputWorkerCustody,
  type SessionPendingInputWorkerReceipt,
} from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import type { SessionMetadataMessageControl } from "../../config/sessions/session-manager-write-contract.js";
import { readSessionPendingInputAuthorityFacts } from "../../config/sessions/session-pending-input-authority.kernel.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { AgentDatabaseAdmissionRestriction } from "../../state/openclaw-agent-execution-domain.js";

export type MetadataWorkerAdmission = (
  stage: "transaction" | "commit",
  restriction?: AgentDatabaseAdmissionRestriction,
) => void;

export function runWithMetadataMessageAdmission<T>(
  context: {
    admit: MetadataWorkerAdmission;
    database: EngineConnection;
    databasePath: string;
    checkMessage?: (facts: unknown) => void;
  },
  controls: SessionMetadataMessageControl | undefined,
  run: (admit: MetadataWorkerAdmission, beforeFreshMessageCommit: () => void) => T,
): { value: T; pendingInputReceipt?: SessionPendingInputWorkerReceipt } {
  let transactionFacts: unknown;
  let pendingAuthorityChecked = false;
  let freshInvitationChecked = false;
  const readAuthority = () => {
    const source = controls?.pendingInput?.facts;
    if (source?.preparedAuthority && source.databasePath !== context.databasePath) {
      return null;
    }
    return source?.preparedAuthority && source.agentId && source.databaseAgentId
      ? readSessionPendingInputAuthorityFacts(
          { db: context.database, path: context.databasePath, agentId: source.databaseAgentId },
          source.sessionKey,
          source.agentId,
        )
      : undefined;
  };
  let commitAdmitted = false;
  const deferredChecks: Array<
    { check: "pending"; authority: ReturnType<typeof readAuthority> } | { check: "fresh" }
  > = [];
  const requestMessageCheck = (check: "pending" | "fresh") => {
    const authority = check === "pending" ? readAuthority() : undefined;
    if (context.checkMessage) {
      context.checkMessage({
        kind: "session-message",
        domainFacts: transactionFacts,
        check,
        authority,
      });
    } else if (commitAdmitted) {
      throw new Error("Session message check was requested after its commit admission");
    } else {
      deferredChecks.push(check === "pending" ? { check, authority } : { check });
    }
    if (check === "pending") {
      pendingAuthorityChecked = true;
    } else if (controls?.mentionInvitation) {
      freshInvitationChecked = true;
    }
  };
  const admit: MetadataWorkerAdmission = (stage) =>
    context.admit(stage, (request, dispatch) => {
      transactionFacts = request.facts;
      dispatch({
        ...request,
        facts: {
          kind: "session-message",
          domainFacts: request.facts,
          ...(stage === "commit" && pendingAuthorityChecked ? { check: "pending" } : {}),
          ...(stage === "commit" && !pendingAuthorityChecked && freshInvitationChecked
            ? { check: "fresh" }
            : {}),
          ...(stage === "commit" && pendingAuthorityChecked ? { authority: readAuthority() } : {}),
          ...(stage === "commit" && deferredChecks.length > 0
            ? { deferredChecks: [...deferredChecks] }
            : {}),
        },
      });
      if (stage === "commit") {
        commitAdmitted = true;
      }
    });
  const write = () => run(admit, () => requestMessageCheck("fresh"));
  const pending = controls?.pendingInput;
  if (!pending) {
    return { value: write() };
  }
  const result = runWithSessionPendingInputWorkerCustody(
    pending.facts,
    pending.relocation,
    () => requestMessageCheck("pending"),
    write,
  );
  return { value: result.value, pendingInputReceipt: result.receipt };
}
