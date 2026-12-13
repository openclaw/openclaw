import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  openclawIdTunnelRolePolicy,
  prepareOpenClawIdTunnelPrincipal,
} from "../../gateway/openclaw-id/tunnel-principal.js";
import {
  isOperatorRoleSourcePolicyCurrent,
  sourceRolePolicy,
} from "../../gateway/operator-role-source-policy.js";
import { GatewayOperatorRecoveryAuthorizationError } from "../../infra/restart-recovery-errors.js";
import { resolveCronCreatorSandbox } from "../creator-sandbox.js";
import { CronOperatorSourceError } from "../operator-source-error.js";
import { readCronOperatorSnapshotForRun } from "../operator-source-snapshot.js";
import type { CronStoredJob } from "../types.js";

/** Check stored member policy before session creation, without retiring transient failures. */
export async function prepareCronCreatorSandbox(
  cfg: OpenClawConfig,
  job: CronStoredJob,
  signal?: AbortSignal,
): Promise<"required" | undefined> {
  signal?.throwIfAborted();
  const snapshot = readCronOperatorSnapshotForRun(job);
  const principal = snapshot?.openclawIdPrincipal;
  try {
    if (snapshot && principal?.kind === "member") {
      await prepareOpenClawIdTunnelPrincipal(principal);
      signal?.throwIfAborted();
      if (
        !isOperatorRoleSourcePolicyCurrent(
          snapshot.rolePolicy,
          sourceRolePolicy(openclawIdTunnelRolePolicy(principal)),
          snapshot.scopes,
        )
      ) {
        throw new GatewayOperatorRecoveryAuthorizationError(
          "Restart recovery operator source policy changed.",
        );
      }
    }
    const sandbox = await resolveCronCreatorSandbox(cfg, job, principal);
    signal?.throwIfAborted();
    return sandbox;
  } catch (error) {
    if (!signal?.aborted && error instanceof GatewayOperatorRecoveryAuthorizationError) {
      throw new CronOperatorSourceError(error);
    }
    throw error;
  }
}
