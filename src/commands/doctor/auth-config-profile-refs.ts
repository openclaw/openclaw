import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
export function countGeminiAuthProfiles(
  auth: Record<string, unknown> | undefined,
  profileIdMap: ReadonlyMap<string, string>,
): number {
  return (
    [...profileIdMap.keys()].filter((id) => id.startsWith("gemini:")).length ||
    Object.keys(isRecord(auth?.profiles) ? auth.profiles : {}).filter((id) =>
      id.startsWith("gemini:"),
    ).length
  );
}

export function finishGeminiAuthConfigRepair(params: {
  source: OpenClawConfig;
  config: OpenClawConfig;
  changed: boolean;
  warnings: string[];
  geminiProfiles: number;
}): { config: OpenClawConfig; changes: string[]; warnings: string[] } {
  const { source, warnings, geminiProfiles } = params;
  const models = repairRetiredConfigModelRefs(params.config, ({ modelRef }) => {
    const replacement = migrateGeminiModelRef(modelRef);
    return replacement
      ? { kind: "replace", modelRef: replacement, reason: "reference-preservation" }
      : { kind: "unchanged" };
  });
  const config = models.config;
  const removedGemini = removeGeminiPlugin(config as Record<string, unknown>);
  const geminiChanged =
    (params.changed && geminiProfiles > 0) || models.changes.length > 0 || removedGemini;
  const changed = params.changed || geminiChanged;
  if (changed) {
    copyConfigResolutionFactsThroughRewrite(source, config);
  }
  return {
    config: changed ? config : source,
    changes: geminiChanged
      ? [
          `Migrated Google AI Ultra plan sign-ins to the Google provider: ${geminiProfiles} profiles, ${models.changes.length} config model refs; removed the gemini plugin.`,
        ]
      : changed
        ? ["Migrated legacy auth profile config to current providers."]
        : [],
    warnings,
  };
}
