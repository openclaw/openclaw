import { isDeepStrictEqual } from "node:util";
import {
  importLegacyMemberSnapshot,
  type LegacyOpenClawIdMemberRoleImport,
} from "../../gateway/openclaw-id/member-source-role-import.js";
import {
  decodeGatewayOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
} from "../../gateway/operator-run-recovery-source.codec.js";
import { resolveCronOperatorExecutionRevision } from "../service/jobs-tool-policy.js";
import { parseCronStreamSandboxTarget } from "../stream-sandbox-target.js";
import type { CronStoredJob } from "../types.js";

/** Payload, native stream, and sandbox targets retain independent captured grants. */
export function importLegacyCronMemberSources(
  job: CronStoredJob,
  input: LegacyOpenClawIdMemberRoleImport,
): CronStoredJob {
  let next = job;
  if (job.operatorSource) {
    try {
      const source = decodeGatewayOperatorRecoverySource(job.operatorSource.source);
      // A channel reference is not an OpenClaw ID snapshot and cannot acquire its role.
      if (source.kind !== "channel" && isDeepStrictEqual(source, job.operatorSource.source)) {
        const snapshot = importLegacyMemberSnapshot(source.snapshot, input);
        if (snapshot !== source.snapshot) {
          next = {
            ...next,
            operatorSource: { ...job.operatorSource, source: { ...source, snapshot } },
          };
        }
      }
    } catch {
      // Malformed authority remains unavailable, not repaired from fresh admission.
    }
  }
  const stream = normalizeGatewayOperatorRecoverySnapshot(job.streamOperatorSource);
  if (stream && isDeepStrictEqual(stream, job.streamOperatorSource)) {
    const snapshot = importLegacyMemberSnapshot(stream, input);
    if (snapshot !== stream) {
      next = { ...next, streamOperatorSource: snapshot };
    }
  }
  const target = parseCronStreamSandboxTarget(job.streamSandbox);
  if (
    target &&
    isDeepStrictEqual(target, job.streamSandbox) &&
    target.operatorSource.kind === "gateway"
  ) {
    const snapshot = importLegacyMemberSnapshot(target.operatorSource.snapshot, input);
    if (snapshot !== target.operatorSource.snapshot) {
      next = {
        ...next,
        streamSandbox: { ...target, operatorSource: { kind: "gateway", snapshot } },
      };
    }
  }
  if (
    next.streamSandbox !== job.streamSandbox &&
    next.operatorSource &&
    job.operatorSource?.executionRevision === resolveCronOperatorExecutionRevision(job)
  ) {
    next = {
      ...next,
      operatorSource: {
        ...next.operatorSource,
        executionRevision: resolveCronOperatorExecutionRevision(next),
      },
    };
  }
  return next;
}
