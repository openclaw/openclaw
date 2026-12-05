import { isJsonObject, type JsonObject } from "./protocol.js";

export type CodexNativeModelInputTools = readonly string[];

/** Codex hook `tool_name` -> OpenClaw tool id, for every name that differs. */
export type CodexNativeToolNames = ReadonlyMap<string, string>;

/** Stock native hooks flatten the configured V2 namespace without a delimiter. */
export function resolveCodexNativeModelInputTools(config: JsonObject): CodexNativeModelInputTools {
  const features = isJsonObject(config.features) ? config.features : undefined;
  const multiAgent = isJsonObject(features?.multi_agent_v2) ? features.multi_agent_v2 : undefined;
  const namespace =
    typeof multiAgent?.tool_namespace === "string"
      ? multiAgent.tool_namespace.trim()
      : "collaboration";
  return [
    "spawn_agent",
    "multi_agent_v1send_input",
    "send_message",
    "followup_task",
    ...(namespace
      ? [`${namespace}spawn_agent`, `${namespace}send_message`, `${namespace}followup_task`]
      : []),
  ];
}

/** Codex sends exec as `Bash`, stdin writes as `write_stdin`, namespaced spawn as `<ns>spawn_agent`. */
export function buildCodexNativeToolNames(
  tools: CodexNativeModelInputTools = resolveCodexNativeModelInputTools({}),
): CodexNativeToolNames {
  return new Map<string, string>([
    ["Bash", "exec"],
    ["write_stdin", "process"],
    ...tools
      .filter((name) => name.endsWith("spawn_agent"))
      .map((name): [string, string] => [name, "spawn_agent"]),
  ]);
}
