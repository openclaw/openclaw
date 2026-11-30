/** Fields OpenClaw reads from foundry-local-sdk 2.5.0 `ModelInfo`. */
export type LocalModelSummary = {
  id: string;
  alias: string;
  deviceType: string;
  contextWindow: number;
  maxOutputTokens: number;
  fileSizeMb?: number;
};

export type LocalityVerdict =
  | { local: true; model: LocalModelSummary }
  | { local: false; reason: string };

const LOCAL_REGISTRY_PREFIX = "azureml://registries/azureml/";
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[0-9]{1,6}$/u;

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Classifies SDK catalog metadata. Only explicit Foundry Local on-device chat entries pass;
 * registered external, test, non-chat, or malformed entries never appear as local models.
 */
export function classifyFoundryModel(info: unknown): LocalityVerdict {
  if (!info || typeof info !== "object") {
    return { local: false, reason: "metadata missing" };
  }
  const entry = info as Record<string, unknown>;
  const id = entry.id;
  if (typeof id !== "string" || !MODEL_ID.test(id)) {
    return { local: false, reason: "invalid model id" };
  }
  if (entry.providerType !== "FoundryLocal") {
    return { local: false, reason: `provider type ${String(entry.providerType)}` };
  }
  if (typeof entry.uri !== "string" || !entry.uri.startsWith(LOCAL_REGISTRY_PREFIX)) {
    return { local: false, reason: "model source is not the Foundry Local registry" };
  }
  if (entry.isTestModel !== false && entry.isTestModel !== undefined) {
    return { local: false, reason: "test model" };
  }
  if (entry.task !== "chat-completion") {
    return { local: false, reason: `task ${String(entry.task)}` };
  }
  const runtime = entry.runtime as Record<string, unknown> | undefined;
  const deviceType = runtime?.deviceType;
  if (deviceType !== "CPU" && deviceType !== "GPU" && deviceType !== "NPU") {
    return { local: false, reason: "runtime device missing" };
  }
  const contextWindow = positiveInteger(entry.contextLength);
  const maxOutputTokens = positiveInteger(entry.maxOutputTokens);
  if (!contextWindow || !maxOutputTokens) {
    return { local: false, reason: "token limits missing" };
  }
  const alias = typeof entry.alias === "string" && entry.alias ? entry.alias : id;
  const fileSizeMb = positiveInteger(entry.fileSizeMb);
  return {
    local: true,
    model: {
      id,
      alias,
      deviceType,
      contextWindow,
      maxOutputTokens,
      ...(fileSizeMb ? { fileSizeMb } : {}),
    },
  };
}

export function selectLocalModels(infos: readonly unknown[]): LocalModelSummary[] {
  const seen = new Set<string>();
  const models: LocalModelSummary[] = [];
  for (const info of infos) {
    const verdict = classifyFoundryModel(info);
    if (verdict.local && !seen.has(verdict.model.id)) {
      seen.add(verdict.model.id);
      models.push(verdict.model);
    }
  }
  return models.toSorted((a, b) => a.id.localeCompare(b.id));
}
