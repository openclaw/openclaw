import { listAgentEntries } from "../agents/agent-scope-config.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { modelKey } from "../agents/model-ref-shared.js";
import {
  buildModelAliasIndex,
  inferUniqueProviderFromConfiguredModels,
  resolveModelRefFromString,
} from "../agents/model-selection-shared.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

/**
 * `id` is the normalized provider/model key; `source` is the config path shown in diagnostics.
 */
type AuditModelRef = { id: string; source: string };

/**
 * Collect every configured primary and fallback model that security audits should classify.
 * Agent-specific refs keep source labels precise so findings point at the risky override.
 */
export function collectAuditModelRefs(cfg: OpenClawConfig): AuditModelRef[] {
  const aliasIndex = buildModelAliasIndex({
    cfg,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  });
  const out: AuditModelRef[] = [];
  const add = (value: unknown, source: string, agentId?: string) => {
    if (typeof value !== "string") {
      return;
    }
    const raw = value.trim();
    if (!raw) {
      return;
    }
    const defaultProvider = raw.includes("/")
      ? DEFAULT_PROVIDER
      : (inferUniqueProviderFromConfiguredModels({
          cfg,
          model: raw,
          agentId,
          allowManifestNormalization: false,
        }) ?? DEFAULT_PROVIDER);
    const resolved = resolveModelRefFromString({
      cfg,
      raw,
      defaultProvider,
      aliasIndex,
      allowPluginNormalization: false,
    })?.ref;
    out.push({ id: resolved ? modelKey(resolved.provider, resolved.model) : raw, source });
  };

  add(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model), "agents.defaults.model.primary");
  for (const fallback of resolveAgentModelFallbackValues(cfg.agents?.defaults?.model)) {
    add(fallback, "agents.defaults.model.fallbacks");
  }

  for (const agent of listAgentEntries(cfg)) {
    if (!agent || typeof agent !== "object") {
      continue;
    }
    const id =
      typeof (agent as { id?: unknown }).id === "string" ? (agent as { id: string }).id : "";
    const model = (agent as { model?: unknown }).model;
    if (typeof model === "string") {
      add(model, `agents.entries.${id}.model`, id);
    } else if (model && typeof model === "object") {
      add((model as { primary?: unknown }).primary, `agents.entries.${id}.model.primary`, id);
      const refs = resolveAgentModelFallbackValues(
        model as Parameters<typeof resolveAgentModelFallbackValues>[0],
      );
      for (const fallback of refs) {
        add(fallback, `agents.entries.${id}.model.fallbacks`, id);
      }
    }
  }

  return out;
}
