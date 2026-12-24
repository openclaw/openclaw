import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isStaleLegacyAutoFallback } from "../config/sessions/model-override-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { findSelectedCatalogEntry } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import type { ModelRef, ModelRefNormalizeOptions } from "./model-ref-shared.js";
import { normalizeModelRef } from "./model-selection-normalize.js";
import { resolveStoredModelReset, type ModelVisibilityPolicy } from "./model-visibility-policy.js";
import { OPENAI_PROVIDER_ID } from "./openai-routing.js";

type StoredSelection = {
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  model: ModelRef;
  entry?: Parameters<typeof resolveStoredModelReset>[0]["entry"];
  primary?: { provider: string; model?: string };
  incoming?: { provider: string; model?: string };
  normalization?: ModelRefNormalizeOptions;
};

export function isStaleStoredSelection({
  cfg,
  agentId,
  sessionKey,
  entry,
  primary,
  incoming,
  model,
  normalization,
}: StoredSelection): boolean {
  if (entry?.modelOverrideSource !== "auto") {
    return false;
  }
  if (isStaleLegacyAutoFallback(entry, model, incoming)) {
    return true;
  }
  if (
    !primary?.model ||
    normalizeProviderId(model.provider) !== OPENAI_PROVIDER_ID ||
    normalizeProviderId(primary.provider) !== OPENAI_PROVIDER_ID
  ) {
    return false;
  }
  const provider = normalizeOptionalString(entry.providerOverride);
  const id = normalizeOptionalString(entry.modelOverride);
  if (
    provider &&
    id &&
    provider === normalizeOptionalString(entry.modelOverrideFallbackOriginProvider) &&
    id === normalizeOptionalString(entry.modelOverrideFallbackOriginModel)
  ) {
    return false;
  }
  return (
    resolveAgentHarnessPolicy({
      provider: primary.provider,
      modelId: primary.model,
      config: cfg,
      agentId,
      sessionKey,
    }).runtime === "codex" &&
    normalizeModelRef(OPENAI_PROVIDER_ID, model.model, normalization).model ===
      normalizeModelRef(OPENAI_PROVIDER_ID, primary.model, normalization).model
  );
}

export function resolveStoredSelection(
  params: StoredSelection & {
    visibility: ModelVisibilityPolicy;
    locked?: boolean;
    authoritative: boolean;
    catalog?: readonly ModelCatalogEntry[];
  },
) {
  const { model, visibility, entry, locked, authoritative } = params;
  const chat = (
    findSelectedCatalogEntry({ catalog: params.catalog, ...model }) ??
    findSelectedCatalogEntry({ catalog: visibility.catalog, ...model })
  )?.inference?.chat;
  const stale = isStaleStoredSelection(params);
  const reset = resolveStoredModelReset({ visibility, model, entry, locked, authoritative, stale });
  return {
    reset,
    stale,
    chat,
    clearAccount:
      chat !== false && reset === "reset" && !stale && Boolean(entry && params.primary?.model),
  };
}
