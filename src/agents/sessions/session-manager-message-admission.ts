import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  captureSessionPendingInputWorkerCustody,
  type SessionPendingInputWorkerReceipt,
} from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import type { SessionMetadataMessageControl } from "../../config/sessions/session-manager-write-contract.js";
import type { SessionPendingInputAuthorityFacts } from "../../config/sessions/session-pending-input-authority.js";
import type { SqliteWorkerAdmissionRequest } from "../../infra/sqlite-worker-operation-admission.js";

export function captureSessionMessageAdmission(
  assertCurrent: () => void,
  controls?: { beforeFreshMessageCommit?: () => void },
  message?: { role: string; idempotencyKey?: unknown } | null,
) {
  const pendingInput =
    message === undefined ||
    (message?.role === "user" && typeof message.idempotencyKey === "string")
      ? captureSessionPendingInputWorkerCustody()
      : undefined;
  const control: SessionMetadataMessageControl = {
    ...(pendingInput
      ? { pendingInput: { facts: pendingInput.facts, relocation: pendingInput.relocation } }
      : {}),
    ...(controls?.beforeFreshMessageCommit ? { freshMessageCheck: true } : {}),
  };
  return {
    control,
    assertAdmission(this: void, request: SqliteWorkerAdmissionRequest) {
      const facts = request.facts;
      if (!isRecord(facts) || facts.kind !== "session-message") {
        return request;
      }
      const runCheck = (check: unknown, authority: unknown) => {
        assertCurrent();
        if (check === "pending") {
          if (!pendingInput) {
            throw new Error("Session message has no captured pending input owner");
          }
          pendingInput.assertCurrent(
            // SAFETY: This bound worker alone produces the session-message grant.
            (authority ?? undefined) as SessionPendingInputAuthorityFacts | undefined,
            authority === null ? undefined : assertCurrent,
          );
        } else if (check === "fresh") {
          if (!controls?.beforeFreshMessageCommit) {
            throw new Error("Session message has no captured fresh-message assertion");
          }
          controls.beforeFreshMessageCommit();
        } else if (check !== undefined) {
          throw new Error("Session message requested an invalid admission check");
        }
        assertCurrent();
      };
      if (facts.deferredChecks !== undefined) {
        if (request.stage !== "commit" || !Array.isArray(facts.deferredChecks)) {
          throw new Error("Session message deferred its checks outside the commit admission");
        }
        for (const deferred of facts.deferredChecks) {
          if (!isRecord(deferred) || deferred.check === undefined) {
            throw new Error("Session message requested an invalid admission check");
          }
          runCheck(deferred.check, deferred.authority);
        }
      }
      runCheck(facts.check, facts.authority);
      return { ...request, facts: facts.domainFacts };
    },
    publish(receipt: SessionPendingInputWorkerReceipt | undefined) {
      if (receipt) {
        pendingInput?.publish(receipt);
      }
    },
  };
}
