import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsPatchParams } from "../../packages/gateway-protocol/src/index.js";
import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../agents/model-selection-config.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";

export function* applySessionContextWindowPatch(params: {
  resolveDefaultModel: () => ModelRef | undefined;
  modelSelection?: ModelRef;
  loadModelCatalog: () => Generator<
    void,
    ModelCatalogEntry[] | undefined,
    ModelCatalogSnapshot | undefined
  >;
  runtimeId: (provider: string, model: string, entry: SessionEntry) => string;
  routeVariants: () => readonly ModelCatalogEntry[] | undefined;
  next: SessionEntry;
  patch: SessionsPatchParams;
}): Generator<void, { ok: true } | { ok: false; error: string }, ModelCatalogSnapshot | undefined> {
  if ("contextWindow" in params.patch) {
    const previous = params.next.contextWindow;
    const raw = params.patch.contextWindow;
    if (raw === null) {
      delete params.next.contextWindow;
    } else if (raw !== undefined) {
      params.next.contextWindow = raw.trim();
    }
    if (previous !== params.next.contextWindow) {
      params.next.liveModelSwitchPending = true;
      delete params.next.contextTokens;
      delete params.next.contextTokensSource;
      delete params.next.contextBudgetStatus;
    }
  }
  if (
    !("contextWindow" in params.patch) &&
    !("model" in params.patch) &&
    !("agentRuntime" in params.patch)
  ) {
    return { ok: true };
  }
  const selected = normalizeOptionalString(params.next.contextWindow);
  if (!selected) {
    delete params.next.contextWindow;
    return { ok: true };
  }
  const provider =
    params.modelSelection?.provider ??
    params.next.providerOverride ??
    params.resolveDefaultModel()?.provider;
  const model =
    params.modelSelection?.model ??
    params.next.modelOverride ??
    params.resolveDefaultModel()?.model;
  if (!provider || !model) {
    return { ok: false, error: NO_MODEL_CONFIGURED_MESSAGE };
  }
  const catalog = yield* params.loadModelCatalog();
  const logical = catalog
    ? findModelCatalogEntry(catalog, { provider, modelId: model })
    : undefined;
  const catalogEntry = logical
    ? selectModelCatalogRuntimeEntry({
        entry: logical,
        routeVariants: params.routeVariants() ?? catalog ?? [],
        runtimeId: params.runtimeId(provider, model, params.next),
      }).entry
    : undefined;
  if (catalogEntry?.contextWindows?.some((option) => option.id === selected)) {
    return { ok: true };
  }
  if (!("contextWindow" in params.patch)) {
    delete params.next.contextWindow;
    return { ok: true };
  }
  const allowed = catalogEntry?.contextWindows?.map((option) => option.id).join("|");
  return {
    ok: false,
    error: `contextWindow "${selected}" is not supported for ${provider}/${model}${allowed ? ` (use ${allowed})` : ""}`,
  };
}
