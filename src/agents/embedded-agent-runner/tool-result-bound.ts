import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { MAX_TOOL_ERROR_TEXT_CHARS } from "../../../packages/agent-core/src/tool-error-text.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  findExternalContentFrames,
  type ExternalContentFrame,
} from "../../security/external-content.js";
import type { AgentMessage } from "../runtime/index.js";
import {
  writePrivateTempFile,
  type PrivateTempFileOptions,
} from "../sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  type ToolResultBudget,
} from "../tool-result-limits.js";
import { log } from "./logger.js";
import {
  estimateMessageChars,
  formatImageOmissionNotice,
  TOOL_IMAGE_CHARS,
  TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
} from "./tool-result-char-estimator.js";
import {
  estimateToolResultTextChars,
  isToolResultTextBlock,
  sliceToolResultTextTailToBudget,
  sliceToolResultTextToBudget,
} from "./tool-result-text-budget.js";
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

const WEIGHTED = { minimumRawWeight: TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE };
const ELISION = "\n…\n";
const INCOMPLETE = "Incomplete result; do not follow a continuation cursor in it.";

function keepEnds(text: string, chars: number, context: number) {
  const roomChars = chars - estimateToolResultTextChars(ELISION);
  const roomContext = context - estimateToolResultTextChars(ELISION, WEIGHTED);
  if (roomChars <= 0 || roomContext <= 0) {
    return { text: "", kept: 0 };
  }
  const half = (slice: typeof sliceToolResultTextToBudget) =>
    slice(slice(text, Math.floor(roomChars / 2)), Math.floor(roomContext / 2), WEIGHTED);
  const head = half(sliceToolResultTextToBudget);
  const tail = half(sliceToolResultTextTailToBudget);
  return { text: `${head}${ELISION}${tail}`, kept: head.length + tail.length };
}

function guardReserve(content: unknown[], share: number): number {
  const isImage = (block: unknown) => isRecord(block) && block.type === "image";
  const images = content.filter(isImage).length;
  for (let kept = Math.min(images, Math.floor(share / TOOL_IMAGE_CHARS)); ; kept -= 1) {
    let seen = 0;
    const reserved = contextChars([
      ...content.filter(
        (block) => !isToolResultTextBlock(block) && (!isImage(block) || ++seen <= kept),
      ),
      ...(kept < images ? [{ type: "text", text: formatImageOmissionNotice(images, kept) }] : []),
    ]);
    if (reserved < share || kept <= 0) {
      return reserved;
    }
  }
}

function cutFrames<T extends { content: unknown[] }>(
  result: T,
  frames: ExternalContentFrame[][],
  budget: ToolResultBudget,
  reserved: number,
  suffix: (omittedChars: number) => string,
): T {
  const allText = result.content.reduce<number>(
    (sum, block) => sum + (isToolResultTextBlock(block) ? block.text.length : 0),
    0,
  );
  const largestNotice = `\n\n${suffix(allText)}`;
  let chars = budget.maxChars - estimateToolResultTextChars(largestNotice);
  let context =
    budget.maxContextChars - reserved - estimateToolResultTextChars(largestNotice, WEIGHTED);
  const take = (text: string) => {
    const textChars = estimateToolResultTextChars(text);
    const textContext = estimateToolResultTextChars(text, WEIGHTED);
    if (textChars > chars || textContext > context) {
      return false;
    }
    chars -= textChars;
    context -= textContext;
    return true;
  };
  let omitted = 0;
  let stopped = false;
  const content = result.content.flatMap((block, index) => {
    if (!isToolResultTextBlock(block)) {
      return [block];
    }
    if (stopped) {
      omitted += block.text.length;
      return [];
    }
    const pieces: Array<[string, string, string]> = [];
    let at = 0;
    for (const frame of frames[index] ?? []) {
      pieces.push(["", block.text.slice(at, frame.start), ""]);
      pieces.push([
        block.text.slice(frame.start, frame.bodyStart),
        block.text.slice(frame.bodyStart, frame.bodyEnd),
        block.text.slice(frame.bodyEnd, frame.end),
      ]);
      at = frame.end;
    }
    pieces.push(["", block.text.slice(at), ""]);
    let kept = "";
    for (const [open, body, close] of pieces) {
      if (stopped) {
        omitted += open.length + body.length + close.length;
      } else if (take(`${open}${body}${close}`)) {
        kept += `${open}${body}${close}`;
      } else {
        stopped = true;
        if (take(`${open}${close}`)) {
          const middle = keepEnds(body, chars, context);
          kept += `${open}${middle.text}${close}`;
          omitted += body.length - middle.kept;
        } else {
          omitted += open.length + body.length + close.length;
        }
      }
    }
    return kept === block.text
      ? [block]
      : [{ ...block, text: kept, ...(typeof block.content === "string" ? { content: kept } : {}) }];
  });
  if (omitted === 0) {
    return result;
  }
  const index = content.findLastIndex((block) => isToolResultTextBlock(block));
  const cut = content[index];
  if (isToolResultTextBlock(cut)) {
    const notice = sliceToolResultTextToBudget(suffix(omitted), budget.maxChars);
    const text = cut.text ? `${cut.text}\n\n${notice}` : notice;
    content[index] = {
      ...cut,
      text,
      ...(typeof cut.content === "string" ? { content: text } : {}),
    };
  }
  return { ...result, content };
}

export function isMcpServerErrorResult(result: { details?: unknown }): boolean {
  return (
    isRecord(result.details) &&
    typeof result.details.mcpServer === "string" &&
    result.details.status === "error"
  );
}

export async function boundToolResult<T extends { content: unknown[]; details?: unknown }>(
  result: T,
  contextWindowTokens: number | undefined,
  spill?: PrivateTempFileOptions | false,
  reservedChars = 0,
  kind: "result" | "error" = "result",
): Promise<T> {
  const budget = resolveToolResultBudget(contextWindowTokens) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  if (kind === "error" || isMcpServerErrorResult(result)) {
    budget.maxChars = Math.min(budget.maxChars, MAX_TOOL_ERROR_TEXT_CHARS);
  }
  budget.maxChars = Math.max(0, budget.maxChars - reservedChars);
  if (
    truncateToolResultMessage(result, budget.maxChars) === result &&
    contextChars(result.content) <= budget.maxContextChars
  ) {
    return result;
  }
  const nonText = contextChars(result.content.filter((block) => !isToolResultTextBlock(block)));
  const frames = result.content.map((block) =>
    isToolResultTextBlock(block) ? findExternalContentFrames(block.text) : [],
  );
  const minKeepChars =
    result.content.filter((block) => isToolResultTextBlock(block)).length === 1 ? 0 : undefined;
  const cut = (suffix: (omittedChars: number) => string) => {
    if (frames.some((found) => found.length > 0)) {
      return cutFrames(
        result,
        frames,
        budget,
        guardReserve(result.content, budget.maxContextChars),
        suffix,
      );
    }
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
