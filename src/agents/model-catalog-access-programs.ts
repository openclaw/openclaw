import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCompatibleCyberAccessProgram } from "../shared/model-access-program.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { resolveConfiguredCyberAccessProgram } from "./model-extra-params.js";
import { resolvePermittedOperatorCyberAccessPrograms } from "./operator-access-program.js";
import { modelMatchesProviderModelRoute } from "./provider-model-route.js";

export function resolveOperatorCompatibleCyberAccessProgram(
  authority: AdmittedRunOperatorAuthority | undefined,
  programs: readonly CyberAccessProgram[] | undefined,
  selected: CyberAccessProgram | undefined,
): CyberAccessProgram | undefined {
  return resolveCompatibleCyberAccessProgram(
    programs,
    selected,
    resolvePermittedOperatorCyberAccessPrograms(authority),
  );
}

/** Missing metadata is unknown. Neither model presence nor auth type grants a program. */
export function resolveModelCatalogAccessPrograms(params: {
  snapshot: ModelCatalogSnapshot;
  entry: Pick<ModelCatalogEntry, "provider" | "id">;
  evaluation: ModelAuthAvailabilityEvaluation;
  runtimeId: string;
  isCurrent: () => boolean;
}): CyberAccessProgram[] | undefined {
  const { snapshot, entry, evaluation, runtimeId } = params;
  const provider = normalizeProviderId(entry.provider);
  // Another provider's failed refresh says nothing about this account. A failure without a
  // provider scope (or a bare flag) still counts for every provider: stale rows never grant.
  const failures: NonNullable<ModelCatalogSnapshot["refreshFailures"]> = snapshot.refreshFailures
    ?.length
    ? snapshot.refreshFailures
    : snapshot.refreshFailed
      ? [{ acquisition: "provider" }]
      : [];
  if (
    !params.isCurrent() ||
    evaluation.availability !== true ||
    failures.some(
      (failure) => !failure.provider || normalizeProviderId(failure.provider) === provider,
    ) ||
    snapshot.pendingProviders?.some((pending) => normalizeProviderId(pending) === provider)
  ) {
    return undefined;
  }
  const native =
    evaluation.runtimeAuth?.id === runtimeId && evaluation.runtimeAuth.source === "native";
  const credential = evaluation.selectedCredential;
  const route = evaluation.selectedRoute;
  if (
    !native &&
    (!credential ||
      credential.source === "harness" ||
      !route ||
      route.requestTransportOverrides === "present")
  ) {
    return undefined;
  }
  const outcomes = native
    ? snapshot.nativeProviderOutcomes?.[runtimeId]
    : snapshot.providerOutcomes;
  const outcome = outcomes?.find(
    (candidate) =>
      normalizeProviderId(candidate.provider) === normalizeProviderId(entry.provider) &&
      (native ||
        (credential?.source === "profile"
          ? candidate.profileId === credential.profileId
          : credential?.source === "direct" && candidate.profileId === undefined)),
  );
  if (outcome?.status !== "ready") {
    return undefined;
  }
  const observation = outcome.modelAccessPrograms?.find(
    (candidate) =>
      candidate.modelId === entry.id &&
      candidate.runtimeId === runtimeId &&
      (native ||
        (route &&
          candidate.api !== undefined &&
          candidate.baseUrl !== undefined &&
          modelMatchesProviderModelRoute({
            provider: entry.provider,
            api: candidate.api,
            baseUrl: candidate.baseUrl,
            route,
          }))),
  );
  return observation ? [...observation.cyber] : undefined;
}

/** Only OpenAI's official Responses routes and the Codex runtime send an Access program. */
export function consumesCyberAccessPrograms(params: {
  provider: string;
  runtimeId: string;
  route?: ModelAuthAvailabilityEvaluation["selectedRoute"];
}): boolean {
  const { provider, runtimeId, route } = params;
  return (
    normalizeProviderId(provider) === "openai" &&
    (runtimeId === "codex" ||
      (runtimeId === "openclaw" &&
        route !== undefined &&
        (route.api === "openai-responses" || route.api === "openai-chatgpt-responses") &&
        modelMatchesProviderModelRoute({
          provider,
          api: route.api,
          baseUrl: route.baseUrl,
          route: {
            ...route,
            baseUrl:
              route.api === "openai-responses"
                ? "https://api.openai.com/v1"
                : "https://chatgpt.com/backend-api/codex",
          },
        })))
  );
}

/**
 * One default selection for catalog presentation and physical runtime requests. Configuration
 * wins; otherwise a model whose advertised programs exclude Standard (cyber models advertise
 * only Daybreak Red) uses its one program, and unknown or Standard-capable models use Standard.
 */
export function resolveModelCyberAccessProgramDefault(params: {
  config?: OpenClawConfig;
  agentId?: string;
  provider: string;
  modelId: string;
  runtimeId: string;
  route?: ModelAuthAvailabilityEvaluation["selectedRoute"];
  /** The selected account's programs for this model, route, and runtime; undefined when unknown. */
  advertised?: readonly CyberAccessProgram[];
  permitted?: readonly CyberAccessProgram[];
}): CyberAccessProgram | undefined {
  const { advertised } = params;
  return consumesCyberAccessPrograms(params)
    ? resolveCompatibleCyberAccessProgram(
        advertised,
        resolveConfiguredCyberAccessProgram(
          {
            config: params.config,
            agentId: params.agentId,
            provider: params.provider,
            modelId: params.modelId,
          },
          advertised?.length === 1 ? advertised[0] : "standard",
        ),
        params.permitted,
      )
    : undefined;
}

// OpenAI models, including the Codex provider ids its plugin owns.
const OPENAI_ACCESS_PROGRAM_PROVIDERS = new Set(["openai", "openai-codex", "codex", "codex-cli"]);

/**
 * Daybreak is an OpenAI program. A saved session choice survives model changes so it
 * applies again on an OpenAI model, but any other provider runs that turn as Standard.
 * OpenAI routes keep their explicit entitlement and runtime errors.
 */
export function resolveCyberAccessProgramForProvider(
  program: CyberAccessProgram | undefined,
  provider: string,
): { program: CyberAccessProgram | undefined; notApplied?: CyberAccessProgram } {
  return program === undefined ||
    program === "standard" ||
    OPENAI_ACCESS_PROGRAM_PROVIDERS.has(normalizeProviderId(provider))
    ? { program }
    : { program: "standard", notApplied: program };
}

const CYBER_ACCESS_PROGRAM_NOTICE_LIMIT = 1_000;
const claimedCyberAccessProgramNotices = new Set<string>();

/** One notice per scope, program, and model per process; a restart may repeat it once. */
function claimCyberAccessProgramNotice(key: string): boolean {
  if (claimedCyberAccessProgramNotices.has(key)) {
    return false;
  }
  if (claimedCyberAccessProgramNotices.size >= CYBER_ACCESS_PROGRAM_NOTICE_LIMIT) {
    claimedCyberAccessProgramNotices.clear();
  }
  claimedCyberAccessProgramNotices.add(key);
  return true;
}

/** Applies a turn's Access to its provider and reports a non-OpenAI downgrade once per scope. */
export function resolveTurnCyberAccessProgram(params: {
  program: CyberAccessProgram | undefined;
  provider: string;
  model: string;
  noticeScope: string;
  notify?: (notice: string) => void;
}): CyberAccessProgram | undefined {
  const { program, notApplied } = resolveCyberAccessProgramForProvider(
    params.program,
    params.provider,
  );
  const model = `${params.provider}/${params.model}`;
  if (
    notApplied &&
    params.notify &&
    claimCyberAccessProgramNotice(`${params.noticeScope}\0${notApplied}\0${model}`)
  ) {
    const label = notApplied === "daybreak_red" ? "Daybreak Red" : "Daybreak Blue";
    params.notify(
      `${label} applies only to OpenAI models, so ${model} used Standard access. Your ${label} choice is kept for when this chat returns to an OpenAI model.`,
    );
  }
  return program;
}

/** The application baseline and configured inheritance do not grant Daybreak entitlement. */
export function projectModelCatalogAccessPrograms(
  params: Parameters<typeof resolveModelCatalogAccessPrograms>[0] & {
    config: OpenClawConfig;
    agentId?: string;
  },
): {
  availableAccessPrograms?: { cyber: CyberAccessProgram[] };
  cyberAccessProgramDefault?: CyberAccessProgram;
} {
  const cyber = resolveModelCatalogAccessPrograms(params);
  const cyberAccessProgramDefault = resolveModelCyberAccessProgramDefault({
    config: params.config,
    agentId: params.agentId,
    provider: params.entry.provider,
    modelId: params.entry.id,
    runtimeId: params.runtimeId,
    route: params.evaluation.selectedRoute,
    advertised: cyber,
  });
  return {
    ...(cyber === undefined ? {} : { availableAccessPrograms: { cyber } }),
    ...(cyberAccessProgramDefault === undefined ? {} : { cyberAccessProgramDefault }),
  };
}
