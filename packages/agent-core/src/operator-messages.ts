import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "@openclaw/llm-core/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE = "openclaw.system-update";

export const SYSTEM_PROMPT_UPDATE_HEADER =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.";

function isPromptUpdateFragment(value: unknown): value is { kind: string; text: string } {
  const fragment = asOptionalRecord(value);
  return (
    fragment?.kind === "runtime-instruction" &&
    typeof fragment.text === "string" &&
    fragment.text.startsWith(SYSTEM_PROMPT_UPDATE_HEADER)
  );
}

export function retireRuntimeContextPromptUpdate<
  T extends { customType?: unknown; content?: unknown; details?: unknown },
>(carrier: T): T | undefined {
  if (carrier.customType !== RUNTIME_CONTEXT_CUSTOM_TYPE || typeof carrier.content !== "string") {
    return carrier;
  }
  const details = asOptionalRecord(carrier.details);
  const fragments: unknown[] = Array.isArray(details?.fragments) ? details.fragments : [];
  const updates = fragments.filter(isPromptUpdateFragment);
  let content = carrier.content;
  for (const { text } of updates) {
    content =
      content === text
        ? ""
        : content.endsWith(`\n\n${text}`)
          ? content.slice(0, -(text.length + 2))
          : content.replace(`${text}\n\n`, "");
  }
  if (content === carrier.content) {
    return carrier;
  }
  if (!content.trim()) {
    return undefined;
  }
  return {
    ...carrier,
    content,
    details: { ...details, fragments: fragments.filter((item) => !isPromptUpdateFragment(item)) },
  };
}

export function isSystemPromptUpdateBoundary(value: unknown): boolean {
  const entry = asOptionalRecord(value);
  return (
    entry?.type === "reset" ||
    entry?.type === "compaction" ||
    (entry?.type === "custom" &&
      entry.customType === "openclaw.system-prompt" &&
      asOptionalRecord(entry.data)?.restart === true)
  );
}

export function getOpenClawSystemUpdateKind(value: unknown) {
  const entry = asOptionalRecord(value);
  const message = entry?.type === "message" ? asOptionalRecord(entry.message) : entry;
  if (
    !message ||
    (message.role !== "custom" && message.type !== "custom_message") ||
    message.customType !== SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE
  ) {
    return undefined;
  }
  const kind = asOptionalRecord(message.details)?.kind;
  return kind === "prompt-update" || kind === "runtime-context" ? kind : undefined;
}

export function isOpenClawSystemUpdateMessage(message: {
  role: string;
  customType?: string;
}): boolean {
  return message.role === "custom" && message.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE;
}

export function isExecCompletionInputProvenance(value: unknown): boolean {
  const provenance = asOptionalRecord(value);
  return provenance?.kind === "internal_system" && provenance.sourceTool === "exec";
}

export function isInterruptingInput(message: { role: string; customType?: string }): boolean {
  if (isOpenClawSystemUpdateMessage(message)) {
    return false;
  }
  return (
    message.role !== "user" || !isExecCompletionInputProvenance(Reflect.get(message, "provenance"))
  );
}

export function orderSystemUpdateMessages<T extends { role: string; customType?: string }>(
  messages: T[],
): T[] {
  if (!messages.some(isOpenClawSystemUpdateMessage)) {
    return messages;
  }
  return [
    ...messages.filter((message) => !isOpenClawSystemUpdateMessage(message)),
    ...messages.filter(isOpenClawSystemUpdateMessage),
  ];
}
