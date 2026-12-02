import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  QA_IMAGE_GENERATION_PROMPT_RE,
  QA_IMAGE_GENERATION_SUCCESS,
  QA_MISSING_READ_PATH,
  type FindMockToolPlan,
  type ResponsesInputItem,
} from "./mock-openai-contracts.js";
import { catalogToolResult, hasToolErrorOutput } from "./mock-openai-directives.js";
import {
  classifyScenarioContinuation,
  parseToolOutputJson,
  scenarioHistory,
  stringifyFunctionCallOutput,
} from "./mock-openai-input.js";

/** Undefined means this result cannot settle the fixture; null means its read succeeded. */
export function missingReadError(
  tool: unknown,
  output: string,
  knownRead: boolean,
  isError?: boolean,
): string | null | undefined {
  let errorFlag = isError;
  let diagnostic = output.trim();
  const native = tool === "exec" || tool === "wait";
  if (native && diagnostic.startsWith("[")) {
    const blocks = parseToolOutputJson(diagnostic);
    if (Array.isArray(blocks)) {
      diagnostic = stringifyFunctionCallOutput(blocks).trim();
    }
  }
  let record = diagnostic.startsWith("{")
    ? asOptionalRecord(parseToolOutputJson(diagnostic))
    : undefined;
  if (tool === "dispatch_action" && record?.tool) {
    const result = catalogToolResult(record, "read");
    if (!result) {
      return undefined;
    }
    if (typeof result.isError === "boolean") {
      errorFlag = result.isError;
    }
    diagnostic = stringifyFunctionCallOutput(result.content).trim();
    record = asOptionalRecord(result.details) ?? asOptionalRecord(parseToolOutputJson(diagnostic));
  }
  if (
    native &&
    (record?.status === "waiting" || diagnostic.startsWith("Script running with cell ID "))
  ) {
    return undefined;
  }
  if (native && record?.status === "completed") {
    errorFlag = undefined;
    record = asOptionalRecord(record.value);
    if (!record) {
      return knownRead ? null : undefined;
    }
  }
  const failed =
    errorFlag ??
    (record?.isError === true ||
      record?.is_error === true ||
      record?.status === "failed" ||
      record?.status === "error" ||
      record?.status === "failure" ||
      record?.code === "ENOENT");
  let failure: string | undefined;
  if (record) {
    if (
      errorFlag === false ||
      record.isError === false ||
      record.is_error === false ||
      record.status === "completed" ||
      record.status === "success" ||
      !failed
    ) {
      return knownRead ? null : undefined;
    }
    const error =
      typeof record.error === "string"
        ? record.error
        : (asOptionalRecord(record.error)?.message ?? record.message);
    if (typeof error === "string") {
      failure = error;
    }
  } else if (native && diagnostic.startsWith("Script failed")) {
    const header =
      /^Script failed\r?\nWall time:? [^\r\n]+\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/u.exec(
        diagnostic,
      );
    if (header) {
      failure = diagnostic
        .slice(header[0].length)
        .trimStart()
        .replace(/^Script error:\s*/u, "");
    }
  } else if (errorFlag === false) {
    return knownRead ? null : undefined;
  }
  if (failure !== undefined) {
    // Keep the complete filename, including newlines; remove only trailing worker frames.
    diagnostic = failure.trim().replace(/(?:\r?\n[ \t]+at [^\r\n]+:\d+\)?)+$/u, "");
  }
  // The read tool's formatted error can include the underlying filesystem cause for the same path.
  const path =
    /^(?:Error: )?File not found: ([^\r\n]+?)\.(?: Did you mean: [^\r\n]*\?)?(?: \| ENOENT: no such file or directory, (?:open|access|stat) '\1' \| ENOENT)?$/u.exec(
      diagnostic,
    )?.[1] ??
    /^(?:Error: )?ENOENT: (?:no such file or directory, (?:open|access|stat) )?([^\r\n]+)$/u.exec(
      diagnostic,
    )?.[1];
  if (path !== undefined) {
    return path
      .replace(/^['"]|['"]$/gu, "")
      .split(/[/\\]/u)
      .at(-1) === QA_MISSING_READ_PATH
      ? "ENOENT"
      : undefined;
  }
  if (!knownRead) {
    return undefined;
  }
  const errno = /^(?:Error: )?(E[A-Z0-9_]+)(?:[:\s]|$)/u.exec(diagnostic)?.[1];
  return errno ?? (failure !== undefined || failed ? "tool error" : null);
}

export function imageGenerationFailed(output: string) {
  const result = asOptionalRecord(parseToolOutputJson(output));
  if (!result) {
    return /^(?:Error:|Image generation failed\b)/iu.test(output.trim());
  }
  const isError = [result.is_error, result.isError].find((flag) => typeof flag === "boolean");
  return (
    isError ??
    (hasToolErrorOutput(result, "") ||
      hasToolErrorOutput(asOptionalRecord(result.details) ?? null, ""))
  );
}

export function resolveActiveScenarioTask(
  input: ResponsesInputItem[],
  findPlan?: FindMockToolPlan,
) {
  let imageHandled = false;
  let retryUnexecutedCall = false;
  let projectedReadError: string | null | undefined;
  let pastReadRetry = false;
  for (const { role, text } of scenarioHistory(input)) {
    if (role === "assistant") {
      // Projection loses the phase. A progress update or a reference attachment does not settle generation.
      imageHandled ||=
        text.startsWith(QA_IMAGE_GENERATION_SUCCESS) ||
        /^Background image generation started\./imu.test(text) ||
        (!retryUnexecutedCall &&
          /^(?:I (?:have )?)?(?:generated and )?delivered(?:[.!]$| (?:the|your) (?:requested |generated |lighthouse )?image\b)/iu.test(
            text,
          ));
    } else if (role === "toolResult") {
      // renderMessageBody prefixes retained tool results with their call ID and tool name.
      const receipt = /^tool result(?:: ([^\n]+?))? \(([^)]+)\)\n([\s\S]*)$/u.exec(text);
      const [, callId, name, output] = receipt ?? [];
      imageHandled ||= name === "image_generate" && !imageGenerationFailed(output ?? "");
      if (
        !pastReadRetry &&
        projectedReadError === undefined &&
        output !== undefined &&
        (name === "read" || name === "exec" || name === "wait" || name === "dispatch_action")
      ) {
        const plan = callId ? findPlan?.(callId) : undefined;
        const matchesRead =
          plan?.plannedToolName === "read" && plan.plannedToolArgs?.path === QA_MISSING_READ_PATH;
        if (matchesRead || !plan) {
          projectedReadError = missingReadError(name, output, matchesRead);
        }
      }
    } else if (role === "user") {
      const instruction = text.trim().replace(/^\[System\]\s*/u, "");
      const continuation = classifyScenarioContinuation(instruction);
      pastReadRetry ||= /^retry[.!?]?$/iu.test(instruction);
      retryUnexecutedCall ||= continuation === "tool-retry";
      if (!continuation) {
        return {
          prompt: text,
          projectedReadError,
          requestsImage: !imageHandled && QA_IMAGE_GENERATION_PROMPT_RE.test(text),
        };
      }
    }
  }
  return { prompt: undefined, projectedReadError: undefined, requestsImage: false };
}
