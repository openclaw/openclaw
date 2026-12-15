import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";

type OpenAIReasoningCompatModel = {
  provider?: string | null;
  id?: string | null;
  compat?: unknown;
};

function readCompatReasoningEffortMap(compat: unknown): Record<string, string> {
  const rawMap = asOptionalObjectRecord(asOptionalObjectRecord(compat)?.reasoningEffortMap);
  if (!rawMap) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(rawMap).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function resolveOpenAIReasoningEffortMap(
  model: OpenAIReasoningCompatModel,
  fallbackMap: Record<string, string> = {},
): Record<string, string> {
  return {
    ...fallbackMap,
    ...readCompatReasoningEffortMap(model.compat),
  };
}
