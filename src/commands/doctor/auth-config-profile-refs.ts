import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../config/resolution-facts.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { listMutableCodexRouteAgentEntries } from "./shared/codex-route-agent-entries.js";
import { migrateGeminiModelRef, removeGeminiPlugin } from "./shared/gemini-pilot-migration.js";
import { repairRetiredConfigModelRefs } from "./shared/retired-model-ref-repair.js";

function rewriteMappedAuthProfileRefs(
  config: OpenClawConfig,
  profileIdMap: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  const rewrite = (owner: unknown, key: string) => {
    if (!isRecord(owner) || typeof owner[key] !== "string") {
      return;
    }
    let profileId = owner[key];
    if (key === "apiKey") {
      profileId = normalizeSecretInput(profileId);
    } else if (key === "authProfileId") {
      profileId = profileId.trim();
    }
    const replacement = profileIdMap.get(profileId);
    if (replacement && replacement !== owner[key]) {
      owner[key] = replacement;
      changed = true;
    }
  };
  for (const provider of Object.values(config.models?.providers ?? {})) {
    rewrite(provider, "apiKey");
  }
  for (const model of config.tools?.media?.models ?? []) {
    rewrite(model, "profile");
    rewrite(model, "preferredProfile");
  }
  for (const server of Object.values(config.mcp?.servers ?? {})) {
    rewrite(server.oauth, "authProfileId");
  }
  const agents = [
    config.agents?.defaults,
    ...listMutableCodexRouteAgentEntries(config).map(({ agent }) => agent),
  ];
  for (const agent of agents) {
    if (!isRecord(agent) || !isRecord(agent.models)) {
      continue;
    }
    for (const model of Object.values(agent.models)) {
      rewrite(isRecord(model) ? model.agentRuntime : undefined, "authProfileId");
    }
  }
  return changed;
}

export { rewriteMappedAuthProfileRefs };

export function finishGeminiAuthConfigRepair(params: {
  source: OpenClawConfig;
  config: OpenClawConfig;
  changed: boolean;
  warnings: string[];
  profileIdMap: ReadonlyMap<string, string>;
}): { config: OpenClawConfig; changes: string[]; warnings: string[] } {
  const { source, warnings, profileIdMap } = params;
  const migrated = new Set([...profileIdMap.keys()].filter((id) => id.startsWith("gemini:")));
  const deferred = new Set<string>();
  for (const [id, profile] of Object.entries(source.auth?.profiles ?? {})) {
    if (id.startsWith("gemini:") || profile.provider === "gemini") {
      (profileIdMap.has(id) ? migrated : deferred).add(id);
    }
  }
  for (const id of source.auth?.order?.gemini ?? []) {
    if (id.startsWith("gemini:") && !profileIdMap.has(id)) {
      deferred.add(id);
    }
  }
  const retainedRefs = new Set<string>();
  const models = repairRetiredConfigModelRefs(params.config, ({ modelRef }) => {
    const parsed = splitTrailingAuthProfile(modelRef);
    const pilotRef = parsed.model.startsWith("gemini/") || parsed.profile?.startsWith("gemini:");
    const unbound = !parsed.profile && (deferred.size > 0 || migrated.size === 0);
    const replacement = pilotRef && !unbound ? migrateGeminiModelRef(modelRef, profileIdMap) : null;
    if (pilotRef && !replacement) {
      retainedRefs.add(modelRef);
      if (parsed.profile?.startsWith("gemini:")) {
        deferred.add(parsed.profile);
      }
    }
    return replacement
      ? { kind: "replace", modelRef: replacement, reason: "reference-preservation" }
      : { kind: "unchanged" };
  });
  const config = models.config;
  const removedGemini =
    deferred.size === 0 &&
    retainedRefs.size === 0 &&
    removeGeminiPlugin(config as Record<string, unknown>);
  const geminiChanged =
    (params.changed && migrated.size > 0) || models.changes.length > 0 || removedGemini;
  const summary = `Migrated Google AI Ultra plan sign-ins to the Google provider: ${migrated.size} profiles, ${models.changes.length} config model refs; ${deferred.size} profiles deferred, ${retainedRefs.size} config model refs deferred; ${removedGemini ? "removed" : "retained"} the gemini plugin.`;
  if (!geminiChanged && (deferred.size > 0 || retainedRefs.size > 0)) {
    warnings.push(summary);
  }
  const changed = params.changed || geminiChanged;
  if (changed) {
    copyConfigResolutionFactsThroughRewrite(source, config);
  }
  return {
    config: changed ? config : source,
    changes: geminiChanged
      ? [summary]
      : changed
        ? ["Migrated legacy auth profile config to current providers."]
        : [],
    warnings,
  };
}

/** Plugin installation can retire only after config no longer selects its realm or accounts. */
export function canRetireGeminiPlugin(config: OpenClawConfig): boolean {
  if (
    Object.entries(config.auth?.profiles ?? {}).some(
      ([id, profile]) => id.startsWith("gemini:") || profile.provider === "gemini",
    ) ||
    config.auth?.order?.gemini?.some((id) => id.startsWith("gemini:"))
  ) {
    return false;
  }
  let retained = false;
  repairRetiredConfigModelRefs(config, ({ modelRef }) => {
    const parsed = splitTrailingAuthProfile(modelRef);
    retained ||=
      parsed.model.startsWith("gemini/") || Boolean(parsed.profile?.startsWith("gemini:"));
    return { kind: "unchanged" };
  });
  return !retained;
}
