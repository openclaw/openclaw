import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatErrorMessage } from "../../infra/errors.js";
import type { AgentMessage } from "../runtime/index.js";
import {
  writePrivateTempFile,
  type PrivateTempFileOptions,
} from "../sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
} from "../tool-result-limits.js";
import { log } from "./logger.js";
import {
  estimateMessageChars,
  TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
} from "./tool-result-char-estimator.js";
import { isToolResultTextBlock } from "./tool-result-text-budget.js";
import { getToolResultSpillDetails, truncateToolResultMessage } from "./tool-result-truncation.js";

const SHAPE: AgentMessage = {
  role: "toolResult",
  toolCallId: "",
  toolName: "",
  content: [],
  isError: false,
  timestamp: 0,
};
const contextChars = (content: unknown[]) => estimateMessageChars(SHAPE, content);

const INCOMPLETE = "Incomplete result; do not follow a continuation cursor in it.";

export async function boundToolResult<T extends { content: unknown[]; details?: unknown }>(
  result: T,
  contextWindowTokens: number | undefined,
  spill?: PrivateTempFileOptions | false,
  reservedChars = 0,
): Promise<T> {
  const budget = resolveToolResultBudget(contextWindowTokens) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  budget.maxChars = Math.max(0, budget.maxChars - reservedChars);
  if (
    truncateToolResultMessage(result, budget.maxChars) === result &&
    contextChars(result.content) <= budget.maxContextChars
  ) {
    return result;
  }
  const nonText = contextChars(result.content.filter((block) => !isToolResultTextBlock(block)));
  const minKeepChars =
    result.content.filter((block) => isToolResultTextBlock(block)).length === 1 ? 0 : undefined;
  const cut = (suffix: (omittedChars: number) => string) => {
    const loose = truncateToolResultMessage(result, budget.maxChars, { suffix, minKeepChars });
    return contextChars(loose.content) <= budget.maxContextChars ||
      nonText >= budget.maxContextChars
      ? loose
      : truncateToolResultMessage(
          result,
          Math.min(budget.maxChars, budget.maxContextChars - nonText),
          { suffix, minKeepChars, minimumRawWeight: TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE },
        );
  };
  const sizeOnly = cut(
    (omitted) => `[... ${Math.max(1, Math.floor(omitted))} chars omitted. ${INCOMPLETE}]`,
  );
  if (sizeOnly === result) {
    return result;
  }
  const producerSpill = getToolResultSpillDetails(result);
  const fullText = result.content
    .flatMap((block) => (isToolResultTextBlock(block) ? [block.text] : []))
    .join("\n");
  let path = spill === false ? undefined : producerSpill?.path;
  if (!path && spill !== false) {
    try {
      path = await writePrivateTempFile("openclaw-tool-result", fullText, spill);
    } catch (error) {
      log.warn(`[tool-result-bounds] spill write failed: ${formatErrorMessage(error)}`);
    }
  }
  if (!path) {
    return sizeOnly;
  }
  const footer = formatFullOutputFooter(path);
  const bounded = cut(
    (omitted) => `[... ${Math.max(1, Math.floor(omitted))} chars omitted. ${INCOMPLETE} ${footer}]`,
  );
  if (
    !bounded.content.some(
      (block) => isToolResultTextBlock(block) && block.text.includes(`${footer}]`),
    )
  ) {
    return sizeOnly;
  }
  const details = bounded.details ?? {};
  if (producerSpill || !isRecord(details)) {
    return bounded;
  }
  return { ...bounded, details: { ...details, spill: { path, chars: fullText.length } } };
}
