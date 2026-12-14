import { randomUUID } from "node:crypto";
import {
  createPromotedPlainTextToolCallEvents,
  normalizePlainTextToolCallStreamEvents,
  parseStandalonePlainTextToolCallBlocks,
  projectScrubbedPlainTextToolCallMessage,
  projectStandalonePlainTextToolCallMessage as projectPlainTextToolCallMessage,
  type PlainTextToolCallBlock,
  type PlainTextToolCallMessageNormalization,
  type PlainTextToolCallNameMatcher,
} from "../../../../packages/tool-call-repair/src/index.js";
import { mapAssistantMessageStream } from "../../../llm/utils/stream-wrapper.js";
import { createCodeRegionResolver } from "../../../shared/text/code-regions.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import type { StreamFn } from "../../runtime/index.js";
import { createStreamIteratorWrapper } from "../../stream-iterator-wrapper.js";
import { isThinkingLikeBlock } from "../../thinking-block.js";
import { couldNormalizeToolNamePrefixToAllowedTool } from "../../tool-policy.js";
import { findDeclaredTool, resolveToolCallName } from "./attempt-tool-call-name-resolution.js";

type AssistantStream = Awaited<ReturnType<StreamFn>>;
type ToolCallGuard = {
  reservedToolNames?: readonly string[];
  isCallable?: (name: string) => boolean | undefined;
};

const STANDALONE_TEXT_TOOL_CALL_PROMOTION_STOP_REASONS = new Set<unknown>(["stop", "toolUse"]);

function wrapStreamPromoteStandaloneTextToolCalls(
  stream: AssistantStream,
  context: Parameters<StreamFn>[1],
  allowedToolNames: Set<string>,
  onResult?: (scrubbedEndingToolName: string | undefined) => void,
  guard?: ToolCallGuard,
): AssistantStream {
  const resolveToolName = (name: string) => {
    const requested = name.trim();
    const declared = findDeclaredTool(requested, context.tools);
    if (declared) {
      const callable =
        guard?.isCallable?.(declared.name) ?? isAgentToolExecutionAvailable(declared);
      return callable ? declared.name : null;
    }
    return resolveToolCallName(
      requested,
      allowedToolNames,
      undefined,
      true,
      guard?.reservedToolNames,
    );
  };
  const matcher: PlainTextToolCallNameMatcher = {
    hasExactName: (name) => Boolean(resolveToolName(name)),
    hasNamePrefix: (prefix) => couldNormalizeToolNamePrefixToAllowedTool(prefix, allowedToolNames),
  };
  const resolveProtectedRanges = createCodeRegionResolver();
  const promotedIdBySource = new Map<string, string>();
  let scrubbedEndingToolName: string | undefined;
  const normalizeTerminalMessage = (params: {
    allowPromotion: boolean;
    message: unknown;
    preserveEmptyTextBlocks?: boolean;
  }): PlainTextToolCallMessageNormalization => {
    const scrubbed = projectScrubbedPlainTextToolCallMessage({
      forceIncompleteCandidates: true,
      matcher,
      message: params.message,
      preserveEmptyTextBlocks: params.preserveEmptyTextBlocks,
      resolveProtectedRanges,
      requireAssistantRole: true,
    });
    scrubbedEndingToolName = scrubbed?.endingCall
      ? (parseStandalonePlainTextToolCallBlocks(scrubbed.endingCall)?.at(-1)?.name ??
        /^\s*(?:<function=([^<>\s]+)>|\[(?:tool:)?([^\]\s]+)\])/
          .exec(scrubbed.endingCall)
          ?.slice(1)
          .find(Boolean))
      : undefined;
    if (scrubbed) {
      return { kind: "scrubbed", ...scrubbed };
    }
    if (!params.allowPromotion) {
      return undefined;
    }
    let ordinal = 0;
    const createStableToolCallBlock = (
      block: PlainTextToolCallBlock,
      name: string,
    ): Record<string, unknown> => {
      const sourceKey = `${ordinal}:${block.start}:${block.end}`;
      ordinal += 1;
      const id =
        promotedIdBySource.get(sourceKey) || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      promotedIdBySource.set(sourceKey, id);
      return {
        type: "toolCall",
        id,
        name,
        arguments: block.arguments,
      };
    };
    const promoted = projectPlainTextToolCallMessage({
      allowedStopReasons: STANDALONE_TEXT_TOOL_CALL_PROMOTION_STOP_REASONS,
      allowedToolNames,
      createToolCallBlock: createStableToolCallBlock,
      isRetainableNonTextBlock: isThinkingLikeBlock,
      message: params.message,
      requireAssistantRole: true,
      resolveProtectedRanges,
      resolveToolName,
    });
    return promoted ? { kind: "promoted", ...promoted } : undefined;
  };

  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    const normalized = normalizeTerminalMessage({
      allowPromotion: STANDALONE_TEXT_TOOL_CALL_PROMOTION_STOP_REASONS.has(message.stopReason),
      message,
    });
    onResult?.(scrubbedEndingToolName);
    return (normalized?.message ?? message) as Awaited<ReturnType<typeof originalResult>>;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  const wrappedAsyncIterator = function () {
    const sourceIterator = originalAsyncIterator();
    const source = {
      [Symbol.asyncIterator]: () => sourceIterator,
    } as AsyncIterable<unknown>;
    const normalized = normalizePlainTextToolCallStreamEvents(source, {
      createPromotedToolCallEvents: createPromotedPlainTextToolCallEvents,
      matcher,
      normalizeTerminalMessage,
      protectedRangesFenceCompatible: true,
      resolveProtectedRanges,
    })[Symbol.asyncIterator]();
    let started = false;
    return createStreamIteratorWrapper({
      iterator: normalized,
      next: (iterator) => {
        started = true;
        return iterator.next();
      },
      onReturn: async (iterator, value) => {
        const unopened = !started;
        started = true;
        try {
          return (await iterator.return?.(value)) ?? { done: true, value: undefined };
        } finally {
          if (unopened) {
            await sourceIterator.return?.(value);
          }
        }
      },
    });
  };
  if (!Reflect.set(stream, Symbol.asyncIterator, wrappedAsyncIterator)) {
    throw new TypeError("Cannot replace stream async iterator");
  }

  return stream;
}

export function wrapStreamFnPromoteStandaloneTextToolCalls(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  onResult?: (scrubbedEndingToolName: string | undefined) => void,
  guard?: ToolCallGuard,
): StreamFn {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return baseFn;
  }
  return (model, context, streamOptions) =>
    mapAssistantMessageStream(baseFn(model, context, streamOptions), (stream) =>
      wrapStreamPromoteStandaloneTextToolCalls(stream, context, allowedToolNames, onResult, guard),
    );
}
