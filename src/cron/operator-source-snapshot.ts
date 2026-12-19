import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSameOpenClawIdTunnelPrincipal } from "../gateway/openclaw-id/tunnel-principal.js";
import { resolveCreatorSandbox } from "../gateway/operator-role-policy.js";
import {
  decodeGatewayOperatorRecoverySource,
  gatewayOperatorSnapshot,
} from "../gateway/operator-run-recovery-source.codec.js";
import type { CronStoredJob } from "./types.js";

export function readCronOperatorSnapshot(job: Pick<CronStoredJob, "operatorSource">) {
  return job.operatorSource
    ? gatewayOperatorSnapshot(decodeGatewayOperatorRecoverySource(job.operatorSource.source))
    : undefined;
}

export function resolveCronCreatorSandbox(
  cfg: OpenClawConfig,
  params: {
    actor?: SessionCreatedActor;
    snapshot: ReturnType<typeof readCronOperatorSnapshot>;
    operatorAuthority?: AdmittedRunOperatorAuthority;
  },
): "required" | undefined {
  const { actor, snapshot, operatorAuthority } = params;
  const principal = snapshot?.openclawIdPrincipal;
  if (
    principal?.kind === "member" &&
    principal.authority &&
    "v" in principal.authority &&
    operatorAuthority?.originStartGrant === "operator.cron" &&
    operatorAuthority.profileId === snapshot?.profileId &&
    isSameOpenClawIdTunnelPrincipal(principal, operatorAuthority.openclawIdPrincipal)
  ) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
    if (operatorAuthority.rolePolicy?.sandboxRequired) {
      return "required";
    }
    return actor?.type === "human" &&
      actor.source === "profile" &&
      actor.id === operatorAuthority.profileId
      ? undefined
      : resolveCreatorSandbox(cfg, { actor });
  }
  return resolveCreatorSandbox(cfg, { actor, openclawIdPrincipal: principal });
}
