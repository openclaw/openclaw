import {
  createAcpRuntime,
  inspectAgentModels,
  type AcpRuntimeSessionModels,
  type AcpSessionRecord,
  type InspectAgentModelsOptions,
} from "acpx/runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import { resolveAcpModelMetadata } from "openclaw/plugin-sdk/provider-model-metadata";
import type { OpenClawPluginApi } from "../runtime-api.js";
import { readAcpSelectOption } from "./harness-config-option.js";

export async function inspectNativeModelCatalog(
  agent: string,
  options: InspectAgentModelsOptions & { signal: AbortSignal },
  normalizeLevel: OpenClawPluginApi["runtime"]["agent"]["normalizeThinkingLevel"],
): Promise<ModelCatalogEntry[]> {
  const provider = `acp-${agent}`;
  const entriesFor = (models?: AcpRuntimeSessionModels): ModelCatalogEntry[] =>
    (models?.availableModels ?? []).map(({ modelId: id, name }) => {
      const entry: ModelCatalogEntry = { provider, id, name, nativeRuntime: provider };
      const inferred = resolveAcpModelMetadata(provider, id);
      if (inferred) {
        entry.contextWindow = inferred.contextWindow;
        entry.contextWindowSource = inferred.contextWindowSource;
      }
      return entry;
    });
  if (agent !== "antigravity") {
    return entriesFor(await inspectAgentModels(options));
  }

  // Antigravity reports effort per selected model. Use one private connection for its
  // model menu, without opening the chat runtime, persisting a record or sending a prompt.
  const { agentCommand, signal: generation, timeoutMs = 120_000, ...environment } = options;
  const signal = AbortSignal.any([generation, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  const records = new Map<string, AcpSessionRecord>();
  const runtime = createAcpRuntime({
    ...environment,
    agentRegistry: { resolve: () => agentCommand, list: () => [agent] },
    sessionStore: {
      load: async (key) => records.get(key),
      save: async (record) => {
        records.set(record.acpxRecordId, record);
      },
    },
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    fs: false,
    terminal: false,
  });
  const stop = () => void runtime.shutdown().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    const handle = await runtime.ensureSession({ sessionKey: "catalog", agent, mode: "oneshot" });
    const status = await runtime.getStatus({ handle });
    const entries = entriesFor(status.models);
    const initial = status.details?.configOptions;
    const model = readAcpSelectOption(initial, "model");
    if (model && model.currentValue !== status.models?.currentModelId) {
      return entries;
    }
    for (const entry of entries) {
      let configOptions = initial;
      if (entry.id !== status.models?.currentModelId) {
        if (!model || signal.aborted) {
          continue;
        }
        try {
          const accepted = await runtime.setConfigOption({
            handle,
            key: model.id,
            value: entry.id,
            signal,
          });
          configOptions = accepted.configOptions;
        } catch {
          // A listed model may not be selectable. Its name is still authoritative.
          continue;
        }
        if (readAcpSelectOption(configOptions, "model")?.currentValue !== entry.id) {
          continue;
        }
      }
      const effort = readAcpSelectOption(configOptions, "thought_level");
      if (effort) {
        // Only advertise IDs the chat can send back verbatim, never a normalized alias.
        const thinkingLevels = [
          ...new Set(effort.values.filter((value) => normalizeLevel(value) === value)),
        ];
        if (thinkingLevels.includes(effort.currentValue)) {
          entry.reasoning = thinkingLevels.some((level) => level !== "off");
          entry.compat = { thinkingLevels, defaultThinkingLevel: effort.currentValue };
        }
      }
    }
    return entries;
  } finally {
    signal.removeEventListener("abort", stop);
    await runtime.shutdown();
    generation.throwIfAborted();
  }
}
