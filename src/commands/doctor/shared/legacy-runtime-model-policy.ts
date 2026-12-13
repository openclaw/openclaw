import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getRecord } from "../../../config/legacy.shared.js";
import {
  computeModelPolicyAllowlist,
  hasModelPolicyAllowlistMigrationMarker,
  materializeModelPolicyAllowlist,
} from "../../../config/model-policy-allowlist-migration.js";
import { parseModelPolicyWildcardRef } from "../../../config/model-policy-ref.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { DoctorMaintenancePending } from "../../doctor-maintenance-pending.js";
import type { DoctorPrompter } from "../../doctor-prompter.js";
import { isRecord } from "./legacy-config-record-shared.js";

export function collectLegacyDefaultModelAllowRefs(raw: Record<string, unknown>): string[] | null {
  const defaults = getRecord(getRecord(raw.agents)?.defaults);
  return computeModelPolicyAllowlist({ root: raw, defaults });
}

export function migrateExplicitDefaultModelAllowPolicy(
  raw: Record<string, unknown>,
  changes: string[],
): void {
  if (hasModelPolicyAllowlistMigrationMarker(raw)) {
    return;
  }
  const defaults = getRecord(getRecord(raw.agents)?.defaults);
  const defaultModelPolicy = getRecord(defaults?.modelPolicy);
  const defaultNeedsEvaluation =
    Boolean(getRecord(defaults?.models)) &&
    !(defaultModelPolicy && Object.hasOwn(defaultModelPolicy, "allow"));
  if (!defaultNeedsEvaluation) {
    return;
  }
  const migrated = materializeModelPolicyAllowlist(raw);
  if (migrated.kind === "deferred") {
    return;
  }
  Object.assign(raw, migrated.config);
  changes.push(
    migrated.config.agents?.defaults?.modelPolicy?.allow
      ? "Copied the legacy default model map to agents.defaults.modelPolicy.allow."
      : "Recorded the legacy default model map as unrestricted without creating modelPolicy.allow.",
  );
}

type ModelAllowlistWildcardOffer = {
  agentId?: string;
  before: string[];
  after: string[];
};

function familyWildcard(ref: string): string | null {
  if (parseModelPolicyWildcardRef(ref)) {
    return null;
  }
  const parsed = parseModelCatalogRef(ref.trim());
  if (!parsed) {
    return null;
  }
  const family = parsed.modelId.split("/").slice(0, -1);
  return parseModelPolicyWildcardRef([parsed.provider, ...family, "*"].join("/"))?.key ?? null;
}

function wildcardOffer(
  allow: unknown,
  modelKeys: ReadonlySet<string>,
): Omit<ModelAllowlistWildcardOffer, "agentId"> | null {
  if (!Array.isArray(allow) || allow.length === 0) {
    return null;
  }
  const before = allow.filter((ref): ref is string => typeof ref === "string");
  const refs = new Set(before.map((ref) => ref.trim()));
  if (
    before.length !== allow.length ||
    refs.size !== modelKeys.size ||
    [...refs].some((ref) => !modelKeys.has(ref))
  ) {
    return null;
  }
  const after = new Set<string>();
  for (const ref of before) {
    const wildcard = familyWildcard(ref);
    if (!wildcard) {
      return null;
    }
    after.add(wildcard);
  }
  return { before, after: [...after] };
}

function collectModelAllowlistWildcardOffers(cfg: OpenClawConfig): ModelAllowlistWildcardOffer[] {
  const modelKeys = new Set(
    Object.keys(cfg.agents?.defaults?.models ?? {})
      .map((key) => key.trim())
      .filter(Boolean),
  );
  if (modelKeys.size === 0) {
    return [];
  }
  const offers: ModelAllowlistWildcardOffer[] = [];
  const defaultOffer = wildcardOffer(cfg.agents?.defaults?.modelPolicy?.allow, modelKeys);
  if (defaultOffer) {
    offers.push(defaultOffer);
  }
  for (const [agentId, entry] of Object.entries(cfg.agents?.entries ?? {})) {
    const offer = wildcardOffer(entry?.modelPolicy?.allow, modelKeys);
    if (offer) {
      offers.push({ agentId, ...offer });
    }
  }
  return offers;
}

function applyModelAllowlistWildcardOffers(
  cfg: OpenClawConfig,
  offers: readonly ModelAllowlistWildcardOffer[],
): OpenClawConfig {
  const agents = { ...cfg.agents };
  for (const { agentId, after } of offers) {
    if (agentId === undefined) {
      agents.defaults = {
        ...agents.defaults,
        modelPolicy: { ...agents.defaults?.modelPolicy, allow: after },
      };
      continue;
    }
    const entry = agents.entries?.[agentId];
    agents.entries = {
      ...agents.entries,
      [agentId]: { ...entry, modelPolicy: { ...entry?.modelPolicy, allow: after } },
    };
  }
  return { ...cfg, agents };
}

function collectPromptableModelAllowlistWildcardOffers(params: {
  cfg: OpenClawConfig;
  prompter: Pick<DoctorPrompter, "repairMode">;
}) {
  const { repairMode } = params.prompter;
  return !repairMode.canPrompt || repairMode.updateInProgress
    ? []
    : collectModelAllowlistWildcardOffers(params.cfg);
}

export function checkModelAllowlistWildcardsPending(params: {
  cfg: OpenClawConfig;
  prompter: Pick<DoctorPrompter, "repairMode">;
}): DoctorMaintenancePending {
  return collectPromptableModelAllowlistWildcardOffers(params).length > 0 ? "work" : "none";
}

export async function maybeOfferModelAllowlistWildcards(params: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<{ config: OpenClawConfig; changes: string[] }> {
  const unchanged = { config: params.cfg, changes: [] };
  const offers = collectPromptableModelAllowlistWildcardOffers(params);
  if (offers.length === 0) {
    return unchanged;
  }
  const { note } = await import("../../../../packages/terminal-core/src/note.js");
  note(
    [
      "Your allowed-models list matches your per-model settings, so new models from these providers stay hidden.",
      ...offers.map(
        ({ agentId, before, after }) =>
          `${agentId === undefined ? "agents.defaults" : `agents.entries.${agentId}`}.modelPolicy.allow\n  now: ${before.join(", ")}\n  new: ${after.join(", ")}`,
      ),
    ].join("\n"),
    "Model policy",
  );
  const accepted = await params.prompter.confirmRuntimeRepair({
    message: "Allow all models from these providers instead?",
    initialValue: false,
    requiresInteractiveConfirmation: true,
  });
  if (!accepted) {
    return unchanged;
  }
  return {
    config: applyModelAllowlistWildcardOffers(params.cfg, offers),
    changes: offers.map(
      ({ agentId, after }) =>
        `- ${agentId === undefined ? "agents.defaults" : `agents.entries.${agentId}`}.modelPolicy.allow: ${after.join(", ")}`,
    ),
  };
}

export function modelEntryWithRuntimePolicy(
  entry: unknown,
  runtime: string,
): { changed: boolean; entry: Record<string, unknown> } {
  const next = isRecord(entry) ? { ...entry } : {};
  const currentRuntime = isRecord(next.agentRuntime) ? next.agentRuntime : undefined;
  const currentRuntimeId = normalizeOptionalLowercaseString(currentRuntime?.id);
  if (currentRuntimeId && currentRuntimeId !== "auto") {
    return { changed: false, entry: next };
  }
  next.agentRuntime = { ...currentRuntime, id: runtime };
  return { changed: true, entry: next };
}
