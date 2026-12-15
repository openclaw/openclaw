import {
  createAcpRuntime,
  type AcpSessionRecord,
  type InspectAgentModelsOptions,
} from "acpx/runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawPluginApi } from "../runtime-api.js";
import { readAcpSelectOption } from "./harness-config-option.js";

export async function inspectNativeModelCatalog(
  agent: string,
  options: InspectAgentModelsOptions & { signal: AbortSignal },
  normalizeLevel: OpenClawPluginApi["runtime"]["agent"]["normalizeThinkingLevel"],
): Promise<ModelCatalogEntry[]> {
  const provider = `acp-${agent}`;
  const { agentCommand, signal: generation, timeoutMs = 120_000, ...environment } = options;
  const signal = AbortSignal.any([generation, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  const records = new Map<string, AcpSessionRecord>();
  const catalogChanged = Promise.withResolvers<void>();
  let modelIds: string | undefined;
  const runtime = createAcpRuntime({
    ...environment,
    agentRegistry: { resolve: () => agentCommand, list: () => [agent] },
    sessionStore: {
      load: async (key) => records.get(key),
      save: async (record) => {
        records.set(record.acpxRecordId, record);
        if (agent === "vibe") {
          const next = JSON.stringify(record.acpx?.available_models);
          if (modelIds !== undefined && next !== modelIds) {
            catalogChanged.resolve();
          }
          modelIds = next;
        }
      },
    },
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    fs: false,
    terminal: false,
  });
  const stop = () => {
    catalogChanged.resolve();
    void runtime.shutdown().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const handle = await runtime.ensureSession({ sessionKey: "catalog", agent, mode: "oneshot" });
    const inspect = async (): Promise<ModelCatalogEntry[]> => {
      const status = await runtime.getStatus({ handle });
      const input: ModelCatalogEntry["input"] = [...records.values()].some(
        (record) => record.agentCapabilities?.promptCapabilities?.image,
      )
        ? ["text", "image"]
        : ["text"];
      const entries: ModelCatalogEntry[] = (status.models?.availableModels ?? []).map(
        ({ modelId: id, name }) => ({ provider, id, name, nativeRuntime: provider, input }),
      );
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
            continue;
          }
          if (readAcpSelectOption(configOptions, "model")?.currentValue !== entry.id) {
            continue;
          }
        }
        const effort = readAcpSelectOption(configOptions, "thought_level");
        if (!effort) {
          entry.reasoning = false;
          continue;
        }
        const thinkingLevels = [
          ...new Set(effort.values.filter((value) => normalizeLevel(value) === value)),
        ];
        if (thinkingLevels.includes(effort.currentValue)) {
          entry.reasoning = thinkingLevels.some((level) => level !== "off");
          entry.compat = { thinkingLevels, defaultThinkingLevel: effort.currentValue };
        }
      }
      return entries;
    };
    const entries = await inspect();
    if (agent !== "vibe") {
      return entries;
    }
    const timer = setTimeout(() => catalogChanged.resolve(), 15_500);
    try {
      await catalogChanged.promise;
      if (signal.aborted || modelIds === JSON.stringify(entries.map(({ id }) => id))) {
        return entries;
      }
      return await inspect();
    } finally {
      clearTimeout(timer);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    await runtime.shutdown();
    generation.throwIfAborted();
  }
}
