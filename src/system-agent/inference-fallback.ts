import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { listAgentIds } from "../agents/agent-scope.js";
import { hasAvailableAuthForProvider } from "../agents/model-auth.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  resolveSystemAgentConfiguredRouteFromConfig,
  type SystemAgentConfiguredRoute,
} from "./inference-route.js";
import {
  verifySetupInference,
  type BoundVerifySetupInferenceResult,
  type VerifySetupInferenceResult,
} from "./setup-inference.js";

const RETRYABLE_INFERENCE_STATUSES = new Set([
  "auth",
  "rate_limit",
  "billing",
  "timeout",
  "format",
  "unavailable",
]);

const PROVIDER_WIDE_FAILURE_STATUSES = new Set(["timeout", "unavailable"]);

type InferenceFallbackParams = {
  requestingAgentId?: string;
  runtime: RuntimeEnv;
  config?: OpenClawConfig;
};

type ConfiguredRoutePolicy = {
  expand: (route: SystemAgentConfiguredRoute) => Promise<SystemAgentConfiguredRoute[]>;
  accept: (route: SystemAgentConfiguredRoute) => Promise<boolean>;
  verify: (route: SystemAgentConfiguredRoute) => Promise<VerifySetupInferenceResult>;
};

type ConfiguredRouteResult =
  | { ok: true; route: SystemAgentConfiguredRoute }
  | Extract<VerifySetupInferenceResult, { ok: false }>;

export function verifySystemAgentInferenceWithFallback(
  params: InferenceFallbackParams & { routePolicy: ConfiguredRoutePolicy },
): Promise<ConfiguredRouteResult>;
export function verifySystemAgentInferenceWithFallback(
  params: InferenceFallbackParams,
): Promise<BoundVerifySetupInferenceResult>;

export async function verifySystemAgentInferenceWithFallback(
  params: InferenceFallbackParams & { routePolicy?: ConfiguredRoutePolicy },
): Promise<BoundVerifySetupInferenceResult | ConfiguredRouteResult> {
  const { config: suppliedConfig, routePolicy } = params;
  const snapshot =
    suppliedConfig === undefined
      ? await (await import("../config/config.js")).readConfigFileSnapshot()
      : undefined;
  const config =
    suppliedConfig ??
    (snapshot?.exists && snapshot.valid ? (snapshot.runtimeConfig ?? snapshot.config) : {});
  const requestedAgentId = resolveAmbientOwnerAgentId(config, params.requestingAgentId);
  const candidateAgentIds = new Set([requestedAgentId, ...listAgentIds(config)]);
  const routes: Array<{ agentId: string; provider: string; route: SystemAgentConfiguredRoute }> =
    [];
  for (const agentId of candidateAgentIds) {
    const route = await resolveSystemAgentConfiguredRouteFromConfig(config, agentId, {}, snapshot);
    if (!route) {
      continue;
    }
    const provider = normalizeProviderId(route.provider);
    if (!provider) {
      continue;
    }
    routes.push({ agentId, provider, route });
  }
  const first = routes.find((candidate) => candidate.agentId === requestedAgentId);
  const orderedOwners = [
    ...(first ? [first] : []),
    ...routes
      .filter((candidate) => candidate !== first)
      .toSorted(
        (left, right) =>
          left.provider.localeCompare(right.provider) || left.agentId.localeCompare(right.agentId),
      ),
  ];
  const ordered = routePolicy
    ? (
        await Promise.all(
          orderedOwners.map(async ({ route }) =>
            (await routePolicy.expand(route)).map((expanded) => ({
              agentId: expanded.agentId,
              provider: normalizeProviderId(expanded.provider),
              route: expanded,
            })),
          ),
        )
      ).flat()
    : orderedOwners;
  let lastFailure: Extract<VerifySetupInferenceResult, { ok: false }> | undefined;
  const failedProviders = new Set<string>();
  const attemptedOwners = new Set<string>();
  for (const candidate of ordered) {
    if (failedProviders.has(candidate.provider)) {
      continue;
    }
    const ownerKey = JSON.stringify([
      candidate.provider,
      candidate.route.authProfileId ?? null,
      candidate.route.agentDir ?? null,
      ...(routePolicy ? [candidate.route.model] : []),
    ]);
    if (attemptedOwners.has(ownerKey)) {
      continue;
    }
    if (routePolicy && !(await routePolicy.accept(candidate.route))) {
      continue;
    }
    if (
      !routePolicy &&
      candidate !== first &&
      !(await hasAvailableAuthForProvider({
        provider: candidate.provider,
        cfg: candidate.route.runConfig,
        preferredProfile: candidate.route.authProfileId,
        agentDir: candidate.route.agentDir,
        modelId: candidate.route.model,
      }))
    ) {
      continue;
    }
    attemptedOwners.add(ownerKey);
    if (routePolicy) {
      const result = await routePolicy.verify(candidate.route);
      if (result.ok) {
        return { ok: true, route: candidate.route };
      }
      lastFailure = result;
    } else {
      const result = await verifySetupInference({
        runtime: params.runtime,
        bindSession: true,
        agentId: candidate.agentId,
      });
      if (result.ok) {
        return result;
      }
      lastFailure = result;
    }
    if (!RETRYABLE_INFERENCE_STATUSES.has(lastFailure.status)) {
      return lastFailure;
    }
    if (!routePolicy && PROVIDER_WIDE_FAILURE_STATUSES.has(lastFailure.status)) {
      failedProviders.add(candidate.provider);
    }
  }
  return (
    lastFailure ?? {
      ok: false,
      status: "unknown",
      error: "OpenClaw could not verify a usable inference route. Check model setup and try again.",
    }
  );
}
