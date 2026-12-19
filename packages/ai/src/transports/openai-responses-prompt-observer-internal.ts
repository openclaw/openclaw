import type { Context } from "@openclaw/llm-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { EasyInputMessage } from "openai/resources/responses/responses.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import {
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "./openai-responses-contracts.js";

type ResponsesPromptRequest = {
  instructions?: unknown;
  input?: unknown;
  previous_response_id?: unknown;
};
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

// Diagnostic only: never add a marker to a request or publish its fingerprint.
function historyProbe(request: ResponsesPromptRequest): ResponsesPromptObservation["historyProof"] {
  if (process.env.VITEST !== "1" || process.env.OPENCLAW_LIVE_OPENAI_LONG_CONTEXT !== "1") {
    return undefined;
  }
  const expected = process.env.OPENCLAW_TEST_HISTORY_FINGERPRINTS;
  if (!expected || !/^[a-f0-9]{64}:[a-f0-9]{64}:[a-f0-9]{64}$/u.test(expected)) {
    return undefined;
  }
  const [begin, middle, end] = expected.split(":");
  if (!begin || !middle || !end) {
    return undefined;
  }
  const items: unknown[] = Array.isArray(request.input) ? request.input : [];
  const lastUser = items.findLastIndex((item) => isRecord(item) && item.role === "user");
  const seed = new Set<string>();
  const echo = new Set<string>();
  let dense = false;
  let recall = false;
  for (const [index, item] of items.entries()) {
    if (
      !isRecord(item) ||
      (item.role !== "user" && item.role !== "assistant") ||
      index > lastUser
    ) {
      continue;
    }
    const parts: unknown[] = Array.isArray(item.content) ? item.content : [item.content];
    for (const part of parts) {
      const text =
        typeof part === "string"
          ? part
          : isRecord(part) && (part.type === "input_text" || part.type === "output_text")
            ? part.text
            : undefined;
      if (typeof text !== "string") {
        continue;
      }
      if (index === lastUser) {
        dense ||= text.includes("Reply exactly DENSE-1-OK.");
        recall ||= text.includes(
          "Reply with the durable beginning, middle, and end markers in that order, separated by |, and nothing else.",
        );
        continue;
      }
      const matches = item.role === "user" ? seed : echo;
      for (const [marker] of text.matchAll(/DURABLE-(?:BEGIN|MIDDLE|END)-[A-F0-9-]{36}/gu)) {
        const fingerprint = sha256Hex(marker);
        if (fingerprint === begin || fingerprint === middle || fingerprint === end) {
          matches.add(fingerprint);
        }
      }
    }
  }
  return {
    seedBegin: seed.has(begin),
    seedMiddle: seed.has(middle),
    seedEnd: seed.has(end),
    echoBegin: echo.has(begin),
    echoMiddle: echo.has(middle),
    echoEnd: echo.has(end),
    dense,
    recall,
    continued:
      typeof request.previous_response_id === "string" && request.previous_response_id.length > 0,
  };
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
    const historyProof = historyProbe(request);
    observer({
      ...(historyProof ? { historyProof } : {}),
      ...metadata,
      ...(probe ? { checkpoint: probe(request.input) } : {}),
      promptSource,
      expectedChars: expectedPrompt.length,
      observedChars: observedPrompt.length,
      matchesAssembledPrompt: promptSource !== "missing" && observedPrompt === expectedPrompt,
    });
  };
}
