import {
  createAcpRuntime,
  type AcpSessionRecord,
  type InspectAgentModelsOptions,
} from "acpx/runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawPluginApi } from "../runtime-api.js";
import { readAcpSelectOption } from "./harness-config-option.js";

type NormalizeThinkingLevel = OpenClawPluginApi["runtime"]["agent"]["normalizeThinkingLevel"];

function applyVibeThinking(
  entry: ModelCatalogEntry,
  record: AcpSessionRecord | undefined,
  normalizeLevel: NormalizeThinkingLevel,
) {
  const model = record?.acpx?.config_options?.find((option) => option.category === "model");
  if (model?.type !== "select") {
    return false;
  }
  const choice = model.options
    .flatMap((option) => ("options" in option ? option.options : [option]))
    .find((option) => option.value === entry.id);
  const advertised = choice?._meta?.thinking_levels;
  if (!Array.isArray(advertised)) {
    return false;
  }
  const thinkingLevels = [
    ...new Set(
      advertised.filter(
        (value): value is string => typeof value === "string" && normalizeLevel(value) === value,
      ),
    ),
  ];
  if (thinkingLevels.length) {
    entry.reasoning = thinkingLevels.some((level) => level !== "off");
    entry.compat = { ...entry.compat, thinkingLevels };
    if (!thinkingLevels.includes(entry.compat.defaultThinkingLevel ?? "")) {
      delete entry.compat.defaultThinkingLevel;
    }
    const effort = readAcpSelectOption(record?.acpx?.config_options, "thought_level");
    if (
      entry.id === record?.acpx?.current_model_id &&
      effort &&
      thinkingLevels.includes(effort.currentValue)
    ) {
      entry.compat.defaultThinkingLevel = effort.currentValue;
    }
  }
  return true;
}

export async function inspectNativeModelCatalog(
  agent: string,
  options: InspectAgentModelsOptions & { signal: AbortSignal },
  normalizeLevel: NormalizeThinkingLevel,
  onSnapshot?: (entries: ModelCatalogEntry[]) => Promise<void>,
): Promise<ModelCatalogEntry[]> {
  const provider = `acp-${agent}`;
  const { agentCommand, signal: generation, timeoutMs = 120_000, ...environment } = options;
  const signal = AbortSignal.any([generation, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  const records = new Map<string, AcpSessionRecord>();
  const observationFinished = createDeferred();
  let publishRecord: ((record: AcpSessionRecord) => Promise<void>) | undefined;
  let publication = Promise.resolve();
  const runtime = createAcpRuntime({
    ...environment,
    agentRegistry: { resolve: () => agentCommand, list: () => [agent] },
    sessionStore: {
      load: async (key) => records.get(key),
      save: async (record) => {
        records.set(record.acpxRecordId, record);
        await publishRecord?.(record);
      },
    },
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    fs: false,
    terminal: false,
  });
  const stop = () => {
    observationFinished.resolve();
    void runtime.shutdown().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const handle = await runtime.ensureSession({ sessionKey: "catalog", agent, mode: "oneshot" });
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
    const recordKey = handle.acpxRecordId ?? handle.sessionKey;
    const inspected = new Map(entries.map((entry) => [entry.id, entry]));
    const projectRecord = (record: AcpSessionRecord | undefined) => {
      if (!record) {
        return entries.map((entry) => Object.assign({}, entry));
      }
      const latestInput: ModelCatalogEntry["input"] = record.agentCapabilities?.promptCapabilities
        ?.image
        ? ["text", "image"]
        : ["text"];
      return (record.acpx?.available_models ?? []).map((id) => {
        const entry: ModelCatalogEntry = Object.assign({}, inspected.get(id), {
          provider,
          id,
          name: record.acpx?.available_model_names?.[id] ?? id,
          nativeRuntime: provider,
          input: [...latestInput],
        });
        applyVibeThinking(entry, record, normalizeLevel);
        return entry;
      });
    };
    if (agent === "vibe") {
      const publishSnapshot = (snapshot: ModelCatalogEntry[]) => {
        publication = publication.then(async () => {
          signal.throwIfAborted();
          await onSnapshot?.(snapshot);
        });
        return publication;
      };
      publishRecord = async (record) => {
        if (record.acpxRecordId === recordKey) {
          await publishSnapshot(projectRecord(record));
        }
      };
      await publishSnapshot(projectRecord(records.get(recordKey)));
    }
    for (const entry of entries) {
      if (
        agent === "vibe" &&
        applyVibeThinking(
          entry,
          records.get(handle.acpxRecordId ?? handle.sessionKey),
          normalizeLevel,
        )
      ) {
        continue;
      }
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
    if (agent !== "vibe") {
      return entries;
    }
    const timer = setTimeout(() => observationFinished.resolve(), 15_500);
    try {
      await observationFinished.promise;
    } finally {
      clearTimeout(timer);
    }
    await runtime.shutdown();
    await publication;
    return projectRecord(records.get(recordKey));
  } finally {
    publishRecord = undefined;
    signal.removeEventListener("abort", stop);
    await runtime.shutdown();
    generation.throwIfAborted();
  }
}
