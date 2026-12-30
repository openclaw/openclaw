import {
  ADMIN_SCOPE,
  WRITE_SCOPE,
  authorizeOperatorScopesForRequiredScope,
} from "../method-scopes.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { workerInferenceMetadata } from "../worker-environments/inference-placement.js";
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
export async function listWorkerProfilesWithMachines(context: GatewayRequestContext) {
  const summaries = listWorkerProfiles(context);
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
        const [options, operatingSystems] = await Promise.all([
          context.workerEnvironmentService?.listMachineOptions?.(summary.id),
          context.workerEnvironmentService?.listOperatingSystems?.(summary.id),
        ]);
        const machines = options ?? [];
        return Object.assign(
          resolvedSummary,
          machines.length > 0 ? { machines } : {},
          operatingSystems && operatingSystems.length > 1 ? { operatingSystems } : {},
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
