import type { WorkerOperatingSystem } from "../../plugins/capability-provider.types.js";
import {
  ADMIN_SCOPE,
  WRITE_SCOPE,
  authorizeOperatorScopesForRequiredScope,
} from "../method-scopes.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { workerInferenceMetadata } from "../worker-environments/inference-placement.js";
import {
  lacksBundledRuntime,
  readBundledRuntimeTargets,
} from "../worker-environments/suggested-profile-install.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";

export function dispatchableWorkerProfileIds(
  profiles: readonly { id: string }[],
  { context, client }: Pick<GatewayRequestHandlerOptions, "context" | "client">,
) {
  const role = resolveOperatorRolePolicy(client ?? null, context.getRuntimeConfig());
  const scopes = client?.connect.scopes ?? [];
  const administrator =
    scopes.includes(ADMIN_SCOPE) && (!role || role.scopes.includes(ADMIN_SCOPE));
  const canWrite =
    authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, scopes).allowed &&
    (!role || authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, role.scopes).allowed);
  return profiles
    .filter((profile) => canWrite && (administrator || role?.workerProfiles?.includes(profile.id)))
    .map((profile) => profile.id);
}

export function listWorkerProfiles(context: GatewayRequestContext) {
  if (!context.workerEnvironmentService || !context.workerPlacementDispatchService) {
    return [];
  }
  const profiles = context.getRuntimeConfig().cloudWorkers?.profiles ?? {};
  return Object.entries(profiles)
    .flatMap(([id, profile]) => {
      const providerId = typeof profile.provider === "string" ? profile.provider.trim() : "";
      return id.trim() && providerId
        ? [
            {
              id: id.trim(),
              providerId,
              ...workerInferenceMetadata({ providerId, profileSnapshot: profile }),
            },
          ]
        : [];
    })
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

async function explainUnavailableSystems(
  context: GatewayRequestContext,
  profileId: string,
  systems: readonly WorkerOperatingSystem[],
  sandboxExec: boolean,
  readTargets: typeof readBundledRuntimeTargets,
): Promise<WorkerOperatingSystem[]> {
  const service = context.workerEnvironmentService;
  const install = context.getRuntimeConfig().cloudWorkers?.profiles?.[profileId]?.install;
  const disabledReason = async (system: WorkerOperatingSystem) => {
    if (sandboxExec && service?.sandboxExecTargetError?.(profileId, undefined, system.id)) {
      return "This agent runtime can't use native Windows yet.";
    }
    const target = service?.resolveNodeRuntimeTarget?.(profileId, undefined, system.id);
    return (await lacksBundledRuntime({ install }, target, readTargets))
      ? `This Gateway has no bundled runtime for ${system.label}. Set the profile's install method to npm to use it.`
      : undefined;
  };
  return await Promise.all(
    systems.map(async (system) => {
      if (system.disabledReason) {
        return system;
      }
      const reason = await disabledReason(system).catch((error: unknown) => {
        context.logGateway.warn(
          `worker system check unavailable (${profileId}, ${system.id}): ${formatForLog(error)}`,
        );
        return undefined;
      });
      return reason ? { ...system, disabledReason: reason } : system;
    }),
  );
}

export async function listWorkerProfilesWithMachines(
  context: GatewayRequestContext,
  options: { sandboxExec?: boolean } = {},
) {
  const summaries = listWorkerProfiles(context);
  let bundledTargets: ReturnType<typeof readBundledRuntimeTargets> | undefined;
  const readTargets = () => (bundledTargets ??= readBundledRuntimeTargets());
  return await Promise.all(
    summaries.map(async (summary) => {
      const executionModes = (["worker-turn", "remote-exec"] as const).filter(
        (mode) =>
          context.workerEnvironmentService?.supportsExecutionMode(summary.id, mode) === true,
      );
      const executionMode = executionModes[0];
      const providerDisplayId = context.workerEnvironmentService?.readProviderDisplayId(summary.id);
      const resolvedSummary = Object.assign(
        summary,
        executionMode ? { executionMode, executionModes } : {},
        providerDisplayId ? { providerDisplayId } : {},
      );
      try {
        const [machineOptions, operatingSystems] = await Promise.all([
          context.workerEnvironmentService?.listMachineOptions?.(summary.id),
          context.workerEnvironmentService?.listOperatingSystems?.(summary.id),
        ]);
        const machines = machineOptions ?? [];
        return Object.assign(
          resolvedSummary,
          machines.length > 0 ? { machines } : {},
          operatingSystems && operatingSystems.length > 1
            ? {
                operatingSystems: await explainUnavailableSystems(
                  context,
                  summary.id,
                  operatingSystems,
                  options.sandboxExec === true,
                  readTargets,
                ),
              }
            : {},
        );
      } catch (error) {
        context.logGateway.warn(
          `worker machine catalog unavailable (${summary.id}): ${formatForLog(error)}`,
        );
        return resolvedSummary;
      }
    }),
  );
}

export async function requireActiveWorkerProfile(
  context: GatewayRequestContext,
  profileId: string,
) {
  const summaries = await listWorkerProfilesWithMachines(context);
  const profile = summaries.find((summary) => summary.id === profileId);
  if (!profile) {
    throw new Error(
      `The ${profileId} cloud worker profile is saved but is not active on this Gateway. Wait for the Gateway to restart, then retry; if it does not restart, restart it manually.`,
    );
  }
  return profile;
}
