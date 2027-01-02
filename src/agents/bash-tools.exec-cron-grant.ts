import { buildCronExecOperationBinding } from "../gateway/operator-approval-standing-grants.js";
import type {
  ConsumeCronStandingGrantResult,
  CronStandingGrantRecord,
} from "../gateway/operator-approval-standing-grants.types.js";
import {
  consumeCronStandingGrant,
  validateCronStandingGrant,
} from "../gateway/operator-approval-store.js";
import { lookupCronRunExecSource, type CronRunExecSource } from "../infra/cron-run-exec-source.js";
import { prepareCronExecHostPolicyUse } from "../infra/exec-approvals-cron-policy.js";
import type { ProcessGatewayAllowlistParams } from "./bash-tools.exec-host-gateway.types.js";

export async function prepareCronStandingGrantConsumption(
  params: Pick<
    ProcessGatewayAllowlistParams,
    | "runId"
    | "command"
    | "workdir"
    | "requestedEnv"
    | "legacyScratchRequestedEnv"
    | "bypassHostApprovalFloors"
  >,
  source: CronRunExecSource,
  hostPolicy: Pick<Parameters<typeof prepareCronExecHostPolicyUse>[1], "security" | "ask">,
  loginOperation?: string,
  preserveLoginGrant = false,
) {
  const authority = source.standingGrantAuthority;
  if (!authority || !params.runId) {
    return undefined;
  }
  const runId = params.runId;
  const { context } = authority;
  const binding = (env: Record<string, string> | undefined, operation?: string) =>
    buildCronExecOperationBinding({
      command: params.command,
      cwd: params.workdir,
      env,
      loginOperation: operation,
    });
  const lookup = {
    agentId: source.agentId,
    cronJobId: source.jobId,
    jobConfigRevision: source.jobConfigRevision,
    operationBinding: binding(params.requestedEnv, loginOperation),
    legacyLoginBindings:
      loginOperation && preserveLoginGrant
        ? [
            binding(params.requestedEnv),
            ...(params.legacyScratchRequestedEnv
              ? [binding(params.legacyScratchRequestedEnv)]
              : []),
          ]
        : undefined,
    handle: { ...authority.handle },
  };
  const policy = await prepareCronExecHostPolicyUse(context, {
    ...hostPolicy,
    agentId: source.agentId,
    bypassHostApprovalFloors: params.bypassHostApprovalFloors,
  });
  const assertOccurrence = () => {
    if (lookupCronRunExecSource(runId) !== source) {
      throw new Error("Cron run is no longer active");
    }
    authority.assertCurrent();
    policy.assertCurrent();
  };
  let initial: ConsumeCronStandingGrantResult;
  try {
    assertOccurrence();
    const validate = () =>
      validateCronStandingGrant({
        ...lookup,
        databaseOptions: { path: context.admission.databasePath, env: context.environment },
        assertCurrent: assertOccurrence,
      });
    initial = await validate();
    if (!loginOperation && initial.outcome === "no-grant" && params.legacyScratchRequestedEnv) {
      const legacyBinding = binding(params.legacyScratchRequestedEnv);
      if (legacyBinding !== lookup.operationBinding) {
        lookup.operationBinding = legacyBinding;
        initial = await validate();
      }
    }
    assertOccurrence();
  } catch (error) {
    policy.release();
    throw error;
  }
  if (initial.outcome !== "consumed") {
    policy.release();
    return undefined;
  }
  const expectedGrant = {
    grantId: initial.grant.grantId,
    mintedByApprovalId: initial.grant.mintedByApprovalId,
  };
  let consumed: CronStandingGrantRecord | undefined;
  let terminal = false;
  let ready = false;
  let launchSignal: AbortSignal | undefined;
  const releaseSpawn = (reason?: "retry") => {
    ready = false;
    if (reason !== "retry") {
      terminal = true;
      policy.release();
    }
  };
  const grantExpired = () => consumed?.expiresAtMs != null && consumed.expiresAtMs <= Date.now();
  const assertLaunchActive = () => {
    if (terminal || !ready) {
      throw new Error("Cron standing-grant launch is no longer active");
    }
    assertOccurrence();
    launchSignal?.throwIfAborted();
  };
  const assertCurrent = () => {
    assertLaunchActive();
    if (grantExpired()) {
      throw new Error("Cron standing grant expired before launch");
    }
  };
  return {
    assertCurrent,
    releaseSpawn,
    initiateSpawn<T>(this: void, launch: () => T, settlement?: Promise<unknown>): T {
      assertCurrent();
      try {
        return policy.initiate(launch, settlement);
      } finally {
        releaseSpawn();
      }
    },
    async consume(this: void, signal?: AbortSignal): Promise<ConsumeCronStandingGrantResult> {
      if (terminal) {
        throw new Error("Cron standing-grant launch cannot be replayed");
      }
      releaseSpawn("retry");
      launchSignal = signal;
      let refusedExpiredGrant = false;
      try {
        const assertAttempt = () => {
          assertOccurrence();
          signal?.throwIfAborted();
          if (grantExpired()) {
            refusedExpiredGrant = true;
            throw new Error("Cron standing grant expired before launch");
          }
        };
        const result = await consumeCronStandingGrant(
          context,
          { ...lookup, expectedGrant, recordUse: consumed === undefined },
          assertAttempt,
        );
        if (result.outcome !== "consumed") {
          releaseSpawn();
          return result;
        }
        consumed = result.grant;
        ready = true;
        assertLaunchActive();
        if (grantExpired()) {
          releaseSpawn();
          return { outcome: "expired" };
        }
        return result;
      } catch (error) {
        releaseSpawn();
        if (refusedExpiredGrant) {
          return { outcome: "expired" };
        }
        throw error;
      }
    },
  };
}
