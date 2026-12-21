import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function quickjsExecutorPatch(
  base: Readonly<Record<string, unknown>>,
  agentIds: readonly string[],
): Record<string, unknown> | undefined {
  const agents = isRecord(base.agents) ? base.agents : {};
  if (agents.list !== undefined) {
    return undefined;
  }
  const entries = isRecord(agents.entries) ? agents.entries : undefined;
  const keys = agentIds.map((agentId) =>
    entries ? Object.keys(entries).find((key) => normalizeAgentId(key) === agentId) : agentId,
  );
  if (keys.some((key) => key === undefined)) {
    return undefined;
  }
  return {
    agents: {
      entries: Object.fromEntries(
        keys.flatMap((key) => {
          if (key === undefined) {
            return [];
          }
          const entry = entries?.[key];
          const codeMode =
            isRecord(entry) && isRecord(entry.tools) ? entry.tools.codeMode : undefined;
          return [
            [
              key,
              {
                tools: {
                  codeMode:
                    typeof codeMode === "boolean" || codeMode === "auto"
                      ? { enabled: codeMode, executor: "quickjs" }
                      : { executor: "quickjs" },
                },
              },
            ],
          ];
        }),
      ),
    },
  };
}
