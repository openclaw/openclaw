import type { GatewaySessionRow, ModelCatalogEntry } from "../api/types.ts";

export function isSessionRuntimePinned(runtime: GatewaySessionRow["agentRuntime"]): boolean {
  return runtime?.source === "session-key" || runtime?.source === "session";
}

export function selectableRuntimeId(
  runtime: ModelCatalogEntry["agentRuntime"] | undefined,
): string | undefined {
  return runtime && runtime.source !== "implicit" ? runtime.id : undefined;
}

export function resolveModelRuntimeEntry(
  entry: ModelCatalogEntry | undefined,
  agentRuntime: string | null | undefined,
): ModelCatalogEntry | undefined {
  if (!entry || !agentRuntime || entry.agentRuntime?.id === agentRuntime) {
    return entry;
  }
  const choice = entry.runtimeChoices?.find(
    (candidate) => candidate.agentRuntime.id === agentRuntime,
  );
  return choice
    ? {
        id: entry.id,
        name: entry.name,
        provider: entry.provider,
        alias: entry.alias,
        tags: entry.tags,
        apiKeySupported: entry.apiKeySupported,
        ...choice,
      }
    : undefined;
}
