import { existsSync } from "node:fs";
import { resolveAgentDir, tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope.js";
import { captureAuthProfileAuthorization } from "../../../agents/auth-profiles/authorization.js";
import { resolveStateDir } from "../../../config/paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import { normalizeCronInferenceBinding } from "../../../cron/inference-binding.js";
import { normalizeCronJobCreate } from "../../../cron/normalize.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { readAppliedUpgradeShadowRoots } from "../../../state/state-upgrade-receipts.js";
import { inspectCronJobsForDoctor } from "./store-repair.js";

/** A cron binding proven current for its account just before Doctor renamed that account. */
export type CronBindingRenameProof = { profileId: string; authorizationId: string };
export type CronBindingRenameProofs = ReadonlyMap<string, CronBindingRenameProof>;

export function cronBindingRenameProofKey(job: { storeKey: string; id: string }): string {
  return JSON.stringify([job.storeKey, job.id]);
}

/**
 * A rename rotates the old profile's authorization lifetime, so whether a binding was still
 * current can only be proven before the rename. Read-only: never enrolls, never writes.
 */
export async function proveCronBindingsBeforeAuthRename(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  profileIdMap: ReadonlyMap<string, string>;
}): Promise<CronBindingRenameProofs> {
  const proofs = new Map<string, CronBindingRenameProof>();
  if (params.profileIdMap.size === 0 || !existsSync(resolveOpenClawStateSqlitePath(params.env))) {
    return proofs;
  }
  let shadowRoots: string[] | undefined;
  for (const stored of (await inspectCronJobsForDoctor({ env: params.env })).jobs) {
    const definition = stored.definition;
    try {
      const binding = normalizeCronInferenceBinding(definition?.inferenceBinding);
      const job = binding && definition && normalizeCronJobCreate(definition);
      if (!binding || !job || !params.profileIdMap.has(binding.profileId)) {
        continue;
      }
      const agentId = tryResolveCronJobEffectiveAgentId(
        job,
        tryResolveAmbientOwnerAgentId(params.cfg),
      );
      if (!agentId) {
        continue;
      }
      shadowRoots ??= readAppliedUpgradeShadowRoots(resolveStateDir(params.env));
      // Upgrade recovery refuses enrollment and any authorization other than the recorded one.
      const authority = await captureAuthProfileAuthorization({
        cfg: params.cfg,
        agentDir: resolveAgentDir(params.cfg, agentId, params.env),
        profileId: binding.profileId,
        upgradeRecovery: { recordedId: binding.authorizationId, shadowRoots },
        assertCurrent() {},
      });
      authority.dispose();
      proofs.set(cronBindingRenameProofKey(stored), {
        profileId: binding.profileId,
        authorizationId: binding.authorizationId,
      });
    } catch {
      // Unproven bindings keep today's behavior: left unchanged with recovery advice.
    }
  }
  return proofs;
}
