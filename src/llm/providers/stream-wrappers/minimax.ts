import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { StreamFn } from "../../../agents/runtime/index.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import { streamSimple } from "../../stream.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

function isMinimaxAnthropicMessagesModel(model: { api?: unknown; provider?: unknown }): boolean {
  return (
    model.api === "anthropic-messages" &&
    (model.provider === "minimax" || model.provider === "minimax-portal")
  );
}

function isMinimaxM3Model(model: { id?: unknown }): boolean {
  const modelId = typeof model.id === "string" ? model.id.trim() : "";
  return /^MiniMax-M3(\b|[-.])/i.test(modelId);
}

export function createMinimaxThinkingDisabledWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: ThinkLevel,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (!isMinimaxAnthropicMessagesModel(model) || !isMinimaxM3Model(model)) {
      return underlying(model, context, options);
    }

    return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
      const thinkingType = asOptionalRecord(payload.thinking)?.type;
      if (thinkingLevel === undefined && thinkingType === "disabled") {
        delete payload.thinking;
      } else if (
        thinkingLevel !== "off" &&
        (thinkingType === "enabled" || thinkingType === "disabled")
      ) {
        payload.thinking = { type: "adaptive" };
        const maxTokens = floorPositiveFiniteNumber(options?.maxTokens);
        if (maxTokens !== undefined) {
          payload.max_tokens = maxTokens;
        }
      }
    });
  };
}
