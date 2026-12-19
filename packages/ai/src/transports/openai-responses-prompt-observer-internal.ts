import type { Context } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { EasyInputMessage } from "openai/resources/responses/responses.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import {
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "./openai-responses-contracts.js";

type ResponsesPromptRequest = { instructions?: unknown; input?: unknown };
type ResponsesPromptMetadata = Pick<ResponsesPromptObservation, "egress" | "payloadVariant">;

function readFinalResponsesPrompt(
  request: ResponsesPromptRequest,
): [ResponsesPromptObservation["promptSource"], string] {
  if (typeof request.instructions === "string") {
    return ["instructions", request.instructions] as const;
  }
  const input = Array.isArray(request.input) ? request.input : [];
  const message = input.find((item) => {
    const role = (item as EasyInputMessage).role;
    return role === "developer" || role === "system";
  }) as EasyInputMessage | undefined;
  if (!message) {
    return ["missing", ""] as const;
  }
  const content = message.content;
  const observedPrompt =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((part) => (part.type === "input_text" ? [part.text] : [])).join("")
        : "";
  return [
    message.role === "developer" ? "input.developer" : "input.system",
    observedPrompt,
  ] as const;
}

// In the process-owned live proof, the prepared item is independently bound to
// active session state by assertReplayEgress. Snapshot primitives before routing.
function checkpointProbe(prepared?: ResponsesPromptRequest) {
  if (process.env.VITEST !== "1" || process.env.OPENCLAW_LIVE_OPENAI_LONG_CONTEXT !== "1") {
    return undefined;
  }
  const item: unknown = Array.isArray(prepared?.input) ? prepared.input[0] : undefined;
  if (
    !isRecord(item) ||
    item.type !== "compaction" ||
    typeof item.encrypted_content !== "string" ||
    !item.encrypted_content
  ) {
    return undefined;
  }
  const expected = item.encrypted_content;
  const id = item.id;
  return (input: unknown) => {
    const items: unknown[] = Array.isArray(input) ? input : [];
    const checkpoints = items.filter((entry) => isRecord(entry) && entry.type === "compaction");
    const count = checkpoints.length;
    const only = checkpoints[0];
    return {
      matches:
        count === 1 && isRecord(only) && only.encrypted_content === expected && only.id === id,
      missing: count === 0,
      duplicate: count > 1,
      first: count > 0 && items[0] === only,
      count,
    };
  };
}

export function createResponsesPromptEgressObserver(
  options: object | undefined,
  context: Context,
  prepared?: ResponsesPromptRequest,
) {
  const observer = options ? responsesPromptObserver.get(options) : undefined;
  if (!observer) {
    return undefined;
  }
  const probe = checkpointProbe(prepared);
  const expectedPrompt = prepareSystemPrompt(
    context.systemPrompt ?? "",
    context.preparedSystemPrompt,
  ).instructions;
  return (request: ResponsesPromptRequest, metadata: ResponsesPromptMetadata) => {
    const [promptSource, observedPrompt] = readFinalResponsesPrompt(request);
    observer({
      ...metadata,
      ...(probe ? { checkpoint: probe(request.input) } : {}),
      promptSource,
      expectedChars: expectedPrompt.length,
      observedChars: observedPrompt.length,
      matchesAssembledPrompt: promptSource !== "missing" && observedPrompt === expectedPrompt,
    });
  };
}
