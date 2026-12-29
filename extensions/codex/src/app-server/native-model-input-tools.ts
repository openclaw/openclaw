import { isJsonObject, type JsonObject } from "./protocol.js";

export type CodexNativeModelInputTools = readonly string[];

export type CodexNativeToolNames = ReadonlyMap<string, string>;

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
