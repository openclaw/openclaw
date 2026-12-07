/** Canonical projection from skill workshop config to system-owned cron jobs. */
import {
  listAgentIds,
  resolveAgentConfig,
  resolveAgentModelFallbacksOverride,
  resolveSubagentModelConfigSelectionResult,
  resolveSubagentModelFallbacksOverride,
} from "../agents/agent-scope.js";
import { resolveAvailableAgentHarnessPolicy } from "../agents/harness/availability.js";
import { resolveModelCandidateChain } from "../agents/model-fallback-candidates.js";
import { resolveCliRuntimeExecutionProvider } from "../agents/model-runtime-aliases.js";
import { isCliProvider } from "../agents/model-selection-cli.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import {
  buildModelAliasIndex,
  inferUniqueProviderFromConfiguredModels,
  normalizeModelSelection,
  resolveModelRefFromString,
} from "../agents/model-selection-shared.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveHeartbeatSchedulerSeed } from "../infra/heartbeat-runner.js";
import { resolveHeartbeatPhaseMs } from "../infra/heartbeat-schedule.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import type { ManifestModelIdNormalizationSource } from "../plugins/manifest-model-id-normalization.js";
import { resolveSkillWorkshopConfig } from "../skills/workshop/config.js";
import {
  SKILL_WORKSHOP_MAINTENANCE_PROMPT,
  SKILL_WORKSHOP_MAINTENANCE_TOOLS,
} from "../skills/workshop/maintenance-prompt.js";
import { supportsCronExecutionRoot } from "./execution-root-runtime.js";
import { resolveCronAgentConfigFromSnapshot } from "./isolated-agent/run-config.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { partitionSystemMonitors } from "./system-monitor-jobs.js";
import { SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX } from "./system-owned-declaration.js";
import type { CronJob, CronJobCreate } from "./types.js";

const SKILL_COLLECTION_REVIEW_EVERY_MS = 7 * 24 * 60 * 60_000;
const SKILL_COLLECTION_REVIEW_NO_ROOTED_RUNTIME_REASON = "no-rooted-runtime";

/** Classifies whether a single candidate's runtime can enforce the cron execution root. */
function classifyCandidateCronExecutionRoot(
  cfgWithAgentDefaults: OpenClawConfig,
  agentId: string,
  candidate: { provider: string; model: string },
): "supported" | "unsupported" | "ambiguous" {
  const policy = resolveAvailableAgentHarnessPolicy({
    mode: "projection",
    config: cfgWithAgentDefaults,
    provider: candidate.provider,
    modelId: candidate.model,
    agentId,
  });
  // Implicit/auto runtime selection can still fall back to embedded execution after
  // harness preparation; projection cannot prove rejection here.
  if (policy.runtimeSource === "implicit" || policy.runtime === "auto") {
    return "ambiguous";
  }
  const executionProvider =
    resolveCliRuntimeExecutionProvider({
      cfg: cfgWithAgentDefaults,
      provider: candidate.provider,
      modelId: candidate.model,
      agentId,
    }) ?? candidate.provider;
  return supportsCronExecutionRoot(
    policy.runtime,
    isCliProvider(executionProvider, cfgWithAgentDefaults),
  )
    ? "supported"
    : "unsupported";
}

type SkillReviewChainClassification = {
  eligibility: boolean | undefined;
  candidates?: ReturnType<typeof resolveModelCandidateChain>;
  supports?: ReturnType<typeof classifyCandidateCronExecutionRoot>[];
};

type SkillCollectionReviewRuntimeProjection = {
  /** true: a configured candidate can enforce the root; false: none can; undefined: cannot prove statically. */
  eligibility: boolean | undefined;
  /**
   * Model (provider/model) to pin the job onto when the configured primary provably
   * cannot enforce the execution root and a later candidate may. Without this the
   * weekly review starts on the non-rooted primary (e.g. a Codex-runtime model), is
   * refused admission by assertCronExecutionRootRuntime, and only reaches a rooted
   * runtime via model failover — which is correct but fires a failover every run.
   */
  executionModel?: string;
};

/** Returns eligibility undefined when static config cannot prove the full runtime chain. */
function resolveSkillCollectionReviewRuntimeProjection(
  cfg: OpenClawConfig,
  agentId: string,
  manifestPlugins: ManifestModelIdNormalizationSource,
): SkillCollectionReviewRuntimeProjection {
  const normalization = { manifestPlugins, allowPluginNormalization: false } as const;
  const agentConfig = resolveAgentConfig(cfg, agentId);
  const { cfgWithAgentDefaults } = resolveCronAgentConfigFromSnapshot({
    config: cfg,
    agentConfigOverride: agentConfig,
  });
  const defaultRef = resolveDefaultModelForAgent({
    cfg: cfgWithAgentDefaults,
    agentId,
    ...normalization,
  });
  const selection = resolveSubagentModelConfigSelectionResult({
    cfg,
    agentId,
    agentConfigOverride: agentConfig,
  });
  const selectedRaw = selection ? normalizeModelSelection(selection.raw) : undefined;
  const aliasIndex = buildModelAliasIndex({
    cfg,
    agentId,
    defaultProvider: defaultRef.provider,
    ...normalization,
  });
  const selected = selectedRaw
    ? resolveModelRefFromString({
        cfg,
        agentId,
        aliasIndex,
        ...normalization,
        raw: selectedRaw,
        defaultProvider: !selectedRaw.includes("/")
          ? (inferUniqueProviderFromConfiguredModels({
              cfg,
              agentId,
              model: selectedRaw,
              manifestPlugins,
            }) ?? defaultRef.provider)
          : defaultRef.provider,
      })?.ref
    : defaultRef;
  if (!selected) {
    return { eligibility: undefined };
  }

  const agentModel = agentConfig?.model;
  const inheritsDefaultFallbacks =
    typeof agentModel === "string" &&
    resolveAgentModelPrimaryValue(agentModel) ===
      resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  const defaultFallbacks =
    (inheritsDefaultFallbacks
      ? resolveAgentModelFallbackValues(cfgWithAgentDefaults.agents?.defaults?.model)
      : resolveAgentModelFallbacksOverride(cfgWithAgentDefaults, agentId)) ??
    resolveAgentModelFallbackValues(cfgWithAgentDefaults.agents?.defaults?.model);
  const fallbacksOverride =
    (selection?.source === "subagent" || selection?.source === "default-subagent"
      ? resolveSubagentModelFallbacksOverride(cfgWithAgentDefaults, agentId)
      : defaultFallbacks) ?? defaultFallbacks;

  // Advisory model selections are accepted only against the execution owner's live
  // catalog/policy. Projection cannot prove that acceptance, so also consider the
  // default chain that execution retains when the advisory selection is rejected.
  const chains = [
    { selected, fallbacksOverride },
    { selected: defaultRef, fallbacksOverride: defaultFallbacks },
  ];
  const classifyChain = (chain: (typeof chains)[number]): SkillReviewChainClassification => {
    // A plugin-owned or otherwise unresolved ref may become runnable after runtime preparation.
    // Keep the job enabled unless every configured candidate can be classified now.
    if (
      chain.fallbacksOverride.some(
        (raw) =>
          !resolveModelRefFromString({
            cfg: cfgWithAgentDefaults,
            agentId,
            aliasIndex,
            ...normalization,
            raw,
            defaultProvider: chain.selected.provider,
          }),
      )
    ) {
      return { eligibility: undefined as boolean | undefined };
    }

    const candidates = resolveModelCandidateChain({
      cfg: cfgWithAgentDefaults,
      ...normalization,
      agentId,
      provider: chain.selected.provider,
      model: chain.selected.model,
      requestedRouteResolution: "resolved",
      fallbacksOverride: chain.fallbacksOverride,
    });
    if (candidates.length === 0) {
      return { eligibility: undefined as boolean | undefined };
    }
    const supports = candidates.map((candidate) =>
      classifyCandidateCronExecutionRoot(cfgWithAgentDefaults, agentId, candidate),
    );
    return {
      eligibility: supports.some((support) => support !== "unsupported") as boolean | undefined,
      candidates,
      supports,
    };
  };

  const classified = chains.map(classifyChain);
  const eligibilitySet = new Set(classified.map((entry) => entry.eligibility));
  const eligibility = eligibilitySet.has(true)
    ? true
    : eligibilitySet.has(undefined)
      ? undefined
      : false;

  // Pin from the configured (advisory) chain only, and only when its primary provably
  // cannot enforce the root. Pin to the first candidate that is not proven-unsupported
  // — i.e. where model failover would land anyway once the non-rooted primary is
  // refused — so the job starts there directly instead of failing over every run. A
  // root-capable or ambiguous primary is left as-is, preserving normal model precedence;
  // configured fallbacks still apply, so a pinned ambiguous candidate degrades no worse
  // than today if it too cannot enforce the root at runtime.
  let executionModel: string | undefined;
  const primary = classified[0];
  if (primary?.candidates && primary.supports && primary.supports[0] === "unsupported") {
    const rootedIndex = primary.supports.findIndex((support) => support !== "unsupported");
    const rooted = rootedIndex >= 0 ? primary.candidates[rootedIndex] : undefined;
    if (rooted) {
      executionModel = `${rooted.provider}/${rooted.model}`;
    }
  }

  return { eligibility, executionModel };
}

export function skillCollectionReviewMonitorAgentId(job: CronJob): string | undefined {
  const key = job.declarationKey;
  if (!key?.startsWith(SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX)) {
    return undefined;
  }
  return key.slice(SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX.length) || undefined;
}

function hasStoredExecutionPreference(
  cfg: OpenClawConfig,
  agentId: string,
  jobId: string,
): boolean {
  try {
    const entry = loadSessionEntryReadOnly({
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
      sessionKey: resolveCronAgentSessionKey({
        sessionKey: `cron:${jobId}`,
        agentId,
        mainKey: cfg.session?.mainKey,
        cfg,
      }),
      readConsistency: "latest",
    });
    return Boolean(entry?.modelOverride || entry?.agentRuntimeOverride);
  } catch {
    // An unavailable session store is not evidence that no preference exists.
    return true;
  }
}

/** One system-owned review job per configured agent and its Workshop directory. */
export function* resolveSkillCollectionReviewMonitorSpecs(
  cfg: OpenClawConfig,
  jobs: readonly CronJob[],
  options: { schedulerSeed?: string } = {},
): IterableIterator<{ agentId: string; input: CronJobCreate }> {
  const schedulerSeed = resolveHeartbeatSchedulerSeed(options.schedulerSeed);
  const { retained } = partitionSystemMonitors(jobs, skillCollectionReviewMonitorAgentId);
  const workshopEnabled = resolveSkillWorkshopConfig(cfg).autonomous.mode === "auto";
  // Static projection consumes the selected generation, never provider load planning.
  const manifestPlugins =
    getCurrentPluginMetadataSnapshot({ config: cfg, allowWorkspaceScopedSnapshot: true }) ?? [];
  for (const agentId of listAgentIds(cfg)) {
    const { eligibility: configuredEligibility, executionModel } =
      resolveSkillCollectionReviewRuntimeProjection(cfg, agentId, manifestPlugins);
    const existing = retained.get(agentId);
    // Config cannot prove the execution chain while a stored session can select
    // a different model or runtime. Leave preference validation to the runner.
    const hasEligibleRuntime =
      configuredEligibility === false &&
      existing &&
      hasStoredExecutionPreference(cfg, agentId, existing.id)
        ? undefined
        : configuredEligibility;
    const enabled = workshopEnabled && hasEligibleRuntime !== false;
    yield {
      agentId,
      input: {
        declarationKey: `${SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX}${agentId}`,
        name: `skill-collection-review-${agentId}`,
        ...(executionModel ? { model: executionModel } : {}),
        displayName:
          workshopEnabled && hasEligibleRuntime === false
            ? `[${SKILL_COLLECTION_REVIEW_NO_ROOTED_RUNTIME_REASON}] Skill collection review (${agentId})`
            : `Skill collection review (${agentId})`,
        agentId,
        enabled,
        schedule: {
          kind: "every",
          everyMs: SKILL_COLLECTION_REVIEW_EVERY_MS,
          anchorMs: resolveHeartbeatPhaseMs({
            schedulerSeed,
            agentId,
            intervalMs: SKILL_COLLECTION_REVIEW_EVERY_MS,
          }),
        },
        payload: {
          kind: "agentTurn",
          message: SKILL_WORKSHOP_MAINTENANCE_PROMPT,
          toolsAllow: [...SKILL_WORKSHOP_MAINTENANCE_TOOLS],
        },
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        wakeMode: "next-heartbeat",
      },
    };
  }
}
