import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { listRegisteredAgentHarnesses } from "../agents/harness/registry.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { normalizeStoredOverrideModel } from "../agents/model-selection-persisted.js";
import { parseModelRef } from "../agents/model-selection.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveSelectedAndActiveModel } from "../auto-reply/model-runtime.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions.js";
import { resolveSessionModelOverrideRouteResolution } from "../config/sessions/model-override-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveProjectedAgentRunModel,
  type ProjectedAgentRunIndex,
} from "../infra/agent-run-registry.js";
import { resolveRuntimeCliBackends } from "../plugins/cli-backends.runtime.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { formatAgentRuntimeLabel } from "../shared/agent-runtime-display.js";
import { normalizeSessionSearchLiteral } from "../shared/session-search-text.js";
import { resolveActiveFallbackState } from "../status/fallback-notice-state.js";
import { readSessionFallbackModel } from "../status/session-fallback-model.js";
import { readPreparedGatewayModelMetadata } from "./server-model-catalog-view.js";
import { addSessionListSearchModelFields } from "./session-list-search-fields.js";
import type { SessionRuntimeResolution } from "./session-runtime-resolution.js";
import type {
  GatewaySessionModelSource,
  SessionListRowContext,
} from "./session-utils-contracts.js";
import { resolveSessionSelectedModelRef } from "./session-utils-model-selection.js";
import {
  resolveGatewaySessionThinkingProjectionInternal,
  resolveGatewaySessionUnconfiguredThinkingProjection,
  resolveGatewaySessionUnconfiguredRuntimeProjection,
  resolveSessionDisplayModelIdentityRefCached,
} from "./session-utils-model.js";
import { resolveGatewaySessionRuntimeProjection } from "./session-utils-projection.js";
import type { SessionListModelCatalog } from "./session-utils.types.js";

type ModelSearchRow = Pick<
  Parameters<typeof readSessionRowModelFacts>[0],
  "agentId" | "entry" | "preparedAcpMeta" | "preparedRuntimeOwnership"
> & {
  storedEntry?: SessionEntry;
  materialized?: {
    source: Pick<
      ReturnType<typeof readSessionRowModelFacts>,
      "selectedModel" | "rowModelIdentity"
    > & {
      thinkingProjection: Pick<
        ReturnType<typeof readSessionRowModelFacts>["thinkingProjection"],
        "agentRuntime"
      >;
    };
  };
};

type ModelSearchFields = {
  ref: (provider?: string, model?: string) => boolean;
  runtime: (id?: string) => boolean;
  label: (label: string) => boolean;
};

function visitModelSearchEntry(
  value: SessionEntry | undefined,
  fields: ModelSearchFields,
): boolean {
  if (!value) {
    return true;
  }
  if (
    !fields.ref(value.modelProvider, value.model) ||
    !fields.ref(value.providerOverride, value.modelOverride) ||
    !fields.runtime(value.agentRuntimeOverride) ||
    !fields.runtime(value.agentHarnessId)
  ) {
    return false;
  }
  if (!value.providerOverride || !value.modelOverride) {
    return true;
  }
  const override = normalizeStoredOverrideModel({
    providerOverride: value.providerOverride,
    modelOverride: value.modelOverride,
    routeResolution: resolveSessionModelOverrideRouteResolution(value),
  });
  return fields.ref(override.providerOverride, override.modelOverride);
}

function visitModelSearchRow(row: ModelSearchRow, fields: ModelSearchFields): boolean {
  const ownership = row.preparedRuntimeOwnership?.modelRef;
  if (
    !visitModelSearchEntry(row.storedEntry, fields) ||
    (row.entry !== row.storedEntry && !visitModelSearchEntry(row.entry, fields)) ||
    !fields.ref(ownership?.provider, ownership?.model) ||
    !fields.runtime(row.preparedAcpMeta?.backend)
  ) {
    return false;
  }
  const source = row.materialized?.source;
  if (!source) {
    return true;
  }
  const runtime = source.thinkingProjection.agentRuntime;
  return (
    fields.ref(source.selectedModel?.provider, source.selectedModel?.model) &&
    fields.ref(source.rowModelIdentity.provider, source.rowModelIdentity.model) &&
    fields.runtime(runtime.id) &&
    (!("fallback" in runtime) ||
      typeof runtime.fallback !== "string" ||
      fields.label(formatAgentRuntimeLabel({ id: runtime.id, fallback: runtime.fallback })))
  );
}

/** A conservative vocabulary of admitted identities; never reconstruct thinking facts to reject a query. */
export function prepareSessionRowModelSearch(
  params: Pick<
    Parameters<typeof readSessionRowModelFacts>[0],
    "cfg" | "modelCatalog" | "rowContext"
  > & { rows: Iterable<ModelSearchRow> },
) {
  const fields = new Set<string>(["openclaw", "codex", "auto", "acpx", "-"]);
  const providers = new Set<string>();
  const models = new Set<string>();
  let refs = new Map<string, Set<string>>();
  const bare = new Set<string>();
  const runtimes = new Set<string>();
  const agents = new Set(Object.keys(params.cfg.agents?.entries ?? {}));
  const defaults = new Set([DEFAULT_PROVIDER]);
  const metadata = new Set<PluginMetadataSnapshot | null>([
    readPreparedGatewayModelMetadata(params.cfg),
  ]);
  const lowercaseFields = new Map<string, string>();
  const lower = (value: string) => {
    let text = lowercaseFields.get(value);
    if (text === undefined) {
      text = normalizeSessionSearchLiteral(value);
      lowercaseFields.set(value, text);
    }
    return text;
  };
  const add = (value?: string) => {
    if (value) {
      fields.add(lower(value));
    }
    return true;
  };
  const runtime = (value?: string) => {
    if (!value || runtimes.has(value)) {
      return true;
    }
    runtimes.add(value);
    add(value);
    return add(normalizeOptionalAgentRuntimeId(value));
  };
  const ref = (provider?: string, model?: string) => {
    if (provider && model) {
      let providerModels = refs.get(provider);
      if (!providerModels) {
        refs.set(provider, (providerModels = new Set()));
      } else if (providerModels.has(model)) {
        return true;
      }
      providerModels.add(model);
    } else if (model) {
      bare.add(model);
    }
    if (provider) {
      providers.add(lower(provider));
    }
    if (model) {
      models.add(lower(model));
    }
    return true;
  };
  function* identities() {
    for (const [provider, providerModels] of refs) {
      for (const model of providerModels) {
        yield { provider, model };
      }
    }
  }
  const catalogModel = (model: ModelCatalogEntry) => {
    ref(model.provider, model.id);
    add(model.alias);
    runtime(model.nativeRuntime);
  };
  const collect: ModelSearchFields = { ref, runtime, label: add };
  for (const row of params.rows) {
    agents.add(row.agentId);
    visitModelSearchRow(row, collect);
  }
  for (const agentId of agents) {
    const catalog =
      params.modelCatalog instanceof Map ? params.modelCatalog.get(agentId) : undefined;
    const snapshot = readPreparedGatewayModelMetadata(params.cfg, catalog);
    metadata.add(snapshot);
    for (const allowPluginNormalization of [false, true]) {
      const selected = resolveSessionConfiguredDefault(params.cfg, agentId, {
        allowPluginNormalization,
        manifestPlugins: snapshot ?? [],
        configuredDefaultModelByAgent: params.rowContext.configuredDefaultModelByAgent,
      });
      if (selected) {
        defaults.add(selected.provider);
        ref(selected.provider, selected.model);
      }
    }
    for (const [id, model] of Object.entries(params.cfg.agents?.entries?.[agentId]?.models ?? {})) {
      ref(undefined, id);
      add(model.alias);
      runtime(model.agentRuntime?.id);
    }
    for (const model of [...(catalog?.entries ?? []), ...(catalog?.routeVariants ?? [])]) {
      catalogModel(model);
    }
  }
  for (const [id, model] of Object.entries(params.cfg.agents?.defaults?.models ?? {})) {
    ref(undefined, id);
    add(model.alias);
    runtime(model.agentRuntime?.id);
  }
  for (const [provider, config] of Object.entries(params.cfg.models?.providers ?? {})) {
    runtime(config.agentRuntime?.id);
    for (const model of config.models) {
      ref(provider, model.id);
      runtime(model.agentRuntime?.id);
    }
  }
  if (Array.isArray(params.modelCatalog)) {
    for (const model of params.modelCatalog) {
      catalogModel(model);
    }
  }
  for (const runs of [
    params.rowContext.subagentRuns.inputs.runs.values(),
    params.rowContext.subagentRuns.inputs.inMemoryRuns,
  ]) {
    for (const run of runs) {
      ref(undefined, run.model);
    }
  }
  const inputRefs = refs;
  refs = new Map(Array.from(inputRefs, ([provider, ids]) => [provider, new Set(ids)]));
  for (const snapshot of metadata) {
    for (const plugin of snapshot?.plugins ?? []) {
      for (const id of [...plugin.cliBackends, ...(plugin.setup?.cliBackends ?? [])]) {
        runtime(id);
      }
    }
    const inputs = [
      ...[...identities()].map(({ provider, model }) => ({
        raw: `${provider}/${model}`,
        provider,
      })),
      ...[...bare].flatMap((model) => [...defaults].map((provider) => ({ raw: model, provider }))),
    ];
    // Prepared provider hooks can define aliases absent from catalogs; normalize distinct inputs once.
    for (const input of inputs) {
      for (const allowPluginNormalization of [false, true]) {
        const normalized = parseModelRef(input.raw, input.provider, {
          allowPluginNormalization,
          manifestPlugins: snapshot ?? [],
        });
        ref(normalized?.provider, normalized?.model);
      }
    }
    // Snapshot before adding normalized display refs.
    const displayIdentities = [...identities()];
    for (const identity of displayIdentities) {
      const display = resolveSessionDisplayModelIdentityRefCached({
        cfg: params.cfg,
        ...identity,
        metadataSnapshot: snapshot,
      });
      ref(display.provider, display.model);
    }
  }
  const modelFields: Array<string | undefined> = [];
  for (const identity of identities()) {
    addSessionListSearchModelFields(modelFields, identity);
  }
  for (const provider of providers) {
    addSessionListSearchModelFields(modelFields, { provider });
  }
  for (const model of models) {
    addSessionListSearchModelFields(modelFields, { model });
  }
  for (const field of modelFields) {
    add(field);
  }
  const match = (search: string) => {
    for (const field of fields) {
      if (field.includes(search)) {
        return true;
      }
    }
    // Direct runtime registration is live within a retained registry generation.
    const matchesRuntime = (id: string) =>
      normalizeSessionSearchLiteral(id).includes(search) ||
      normalizeSessionSearchLiteral(normalizeOptionalAgentRuntimeId(id)).includes(search);
    if (
      resolveRuntimeCliBackends("metadata").some((backend) => matchesRuntime(backend.id)) ||
      listRegisteredAgentHarnesses().some(({ harness }) => matchesRuntime(harness.id))
    ) {
      return true;
    }
    // Bare historical models can infer a provider; rejection covers every possible pairing.
    if (search.includes("/")) {
      for (const provider of providers) {
        for (const model of models) {
          if (`${provider}/${model}`.includes(search)) {
            return true;
          }
        }
      }
    }
    return false;
  };
  const covered: ModelSearchFields = {
    ref(provider, model) {
      if (model) {
        return provider ? inputRefs.get(provider)?.has(model) === true : bare.has(model);
      }
      return !provider || fields.has(normalizeSessionSearchLiteral(provider));
    },
    runtime: (id) => !id || runtimes.has(id),
    label: (label) => fields.has(normalizeSessionSearchLiteral(label)),
  };
  return Object.assign(match, {
    coversRow: (row: ModelSearchRow) =>
      agents.has(row.agentId) && visitModelSearchRow(row, covered),
  });
}

const NO_ROW_MODEL_IDENTITY: { provider?: string; model?: string } = {};

type SessionRowModelInputs = {
  cfg: OpenClawConfig;
  key: string;
  agentId: string;
  entry?: SessionEntry;
  preparedAcpMeta?: SessionEntry["acp"] | null;
  preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  /** Null records an admitted absence; only standalone readers may discover metadata. */
  preparedModelMetadata?: PluginMetadataSnapshot | null;
  source: GatewaySessionModelSource;
  rowContext: SessionListRowContext;
  modelCatalog?: SessionListModelCatalog | ModelCatalogEntry[];
  lightweightListRow?: boolean;
  runtimeResolution?: SessionRuntimeResolution;
};

type SessionRowModelFacts = {
  selectedModel: ReturnType<typeof resolveSessionSelectedModelRef>;
  rowModelIdentity: typeof NO_ROW_MODEL_IDENTITY;
  thinkingProjection: ReturnType<typeof resolveGatewaySessionThinkingProjectionInternal>;
  catalogEntry: ModelCatalogEntry | undefined;
};

export type SessionRowSearchModelFacts = Pick<
  SessionRowModelFacts,
  "selectedModel" | "rowModelIdentity"
> & {
  thinkingProjection: Pick<SessionRowModelFacts["thinkingProjection"], "acpMeta" | "agentRuntime">;
};

/** Search needs selected/display model identities and the runtime, without thinking or capacity. */
export function readSessionRowModelFacts(
  params: SessionRowModelInputs,
  purpose: "search",
): SessionRowSearchModelFacts;
export function readSessionRowModelFacts(params: SessionRowModelInputs): SessionRowModelFacts;
export function readSessionRowModelFacts(
  params: SessionRowModelInputs,
  purpose?: "search",
): SessionRowModelFacts | SessionRowSearchModelFacts {
  const { cfg, key, agentId, source, rowContext } = params;
  const lightweight = params.lightweightListRow === true;
  const preparedCatalog =
    params.modelCatalog instanceof Map ? params.modelCatalog.get(agentId) : undefined;
  const metadataSnapshot = preparedCatalog
    ? readPreparedGatewayModelMetadata(cfg, preparedCatalog)
    : params.preparedModelMetadata;
  const selectedModel = resolveSessionSelectedModelRef({
    cfg,
    sessionKey: key,
    source,
    agentId,
    rowContext,
    preparedRuntimeOwnership: params.preparedRuntimeOwnership,
    allowPluginNormalization: !lightweight,
    manifestPlugins: metadataSnapshot === null ? [] : metadataSnapshot,
  });
  const runtimeInput = {
    cfg,
    agentId,
    sessionKey: key,
    entry: params.entry,
    preparedAcpMeta: params.preparedAcpMeta,
  };
  if (!selectedModel) {
    return {
      selectedModel,
      rowModelIdentity: NO_ROW_MODEL_IDENTITY,
      thinkingProjection:
        purpose === "search"
          ? resolveGatewaySessionUnconfiguredRuntimeProjection(runtimeInput)
          : resolveGatewaySessionUnconfiguredThinkingProjection(runtimeInput),
      catalogEntry: undefined,
    };
  }
  const { provider, model } = selectedModel;
  const rowModelIdentity = resolveSessionDisplayModelIdentityRefCached({
    cfg,
    provider,
    model,
    metadataSnapshot,
    rowContext,
  });
  const projection = {
    ...runtimeInput,
    provider,
    model,
    runtimeResolution: params.runtimeResolution,
    metadataSnapshot,
    rowContext,
  };
  if (purpose === "search") {
    return {
      selectedModel,
      rowModelIdentity,
      thinkingProjection: resolveGatewaySessionRuntimeProjection(projection),
    };
  }
  // Entries and provider policy stay bound to the same prepared agent owner.
  const rowModelCatalog =
    params.modelCatalog instanceof Map ? preparedCatalog?.entries : params.modelCatalog;
  // Prepared and lightweight projections never discover missing provider policy.
  const thinkingProjection = resolveGatewaySessionThinkingProjectionInternal({
    ...projection,
    modelCatalog:
      rowModelCatalog ?? (lightweight || metadataSnapshot !== undefined ? [] : undefined),
    modelCatalogRouteVariants: preparedCatalog?.routeVariants,
    providerPolicySource:
      preparedCatalog?.pluginRegistry ??
      (lightweight || metadataSnapshot !== undefined ? "active" : undefined),
  });
  return {
    selectedModel,
    rowModelIdentity,
    thinkingProjection,
    catalogEntry:
      rowModelCatalog && provider && model ? thinkingProjection.capacityCatalogEntry : undefined,
  };
}

export function resolveGatewaySessionActiveModel(params: {
  cfg: OpenClawConfig;
  active?: boolean;
  activeModel?: { provider: string; model: string } | null;
  terminalModel?: { modelProvider: string; model: string } | null;
  agentId: string;
  storeAgentId?: string;
  sessionId?: string;
  sessionKey: string;
  projectedAgentRuns: ProjectedAgentRunIndex;
  selectedModel?: { provider: string; model: string };
  entry?: InternalSessionEntry;
  storePath: string;
}): { provider: string; model: string } | undefined {
  const liveModel = resolveProjectedAgentRunModel({
    agentId: params.agentId,
    sessionId: params.sessionId,
    index: params.projectedAgentRuns,
  });
  if (params.active ?? liveModel !== undefined) {
    return liveModel ?? undefined;
  }
  const { selectedModel } = params;
  if (!params.entry?.fallbackNotice || !selectedModel) {
    return undefined;
  }

  const fallbackEntry =
    params.activeModel === undefined
      ? readSessionFallbackModel({
          selectedProvider: selectedModel.provider,
          selectedModel: selectedModel.model,
          sessionEntry: params.entry,
          config: params.cfg,
          terminalModel: params.terminalModel ?? null,
          sessionScope: {
            agentId: params.storeAgentId ?? params.agentId,
            sessionKey: params.sessionKey,
            storePath: params.storePath,
          },
        })
      : params.activeModel
        ? { modelProvider: params.activeModel.provider, model: params.activeModel.model }
        : undefined;
  const { selected, active } = resolveSelectedAndActiveModel({
    selectedProvider: selectedModel.provider,
    selectedModel: selectedModel.model,
    sessionEntry: fallbackEntry ?? params.entry,
  });
  return resolveActiveFallbackState({
    selectedModelRef: selected.label,
    activeModelRef: active.label,
    config: params.cfg,
    state: params.entry,
  }).active
    ? { provider: active.provider, model: active.model }
    : undefined;
}
