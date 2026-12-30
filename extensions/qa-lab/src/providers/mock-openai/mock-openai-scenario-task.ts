import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  QA_FAILED_READ_PROMPT_RE,
  QA_IMAGE_GENERATION_PROMPT_RE,
  QA_IMAGE_GENERATION_SUCCESS,
  QA_MISSING_READ_PATH,
  type FindMockToolPlan,
  type MockToolPlan,
  type ResponsesInputItem,
} from "./mock-openai-contracts.js";
import {
  extractExactMarkerDirective,
  extractExactReplyDirective,
  hasToolErrorOutput,
} from "./mock-openai-directives.js";
import {
  type ScenarioTaskBoundary,
  classifyScenarioContinuation,
  parseCodeModeOutput,
  parseToolOutputJson,
  scenarioHistory,
  stringifyFunctionCallOutput,
} from "./mock-openai-input.js";

export function missingReadError(
  tool: unknown,
  output: string,
  knownRead: boolean,
  isError?: boolean,
  expectedPath: string = QA_MISSING_READ_PATH,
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
    : native && diagnostic.startsWith("exec failed (")
      ? parseCodeModeOutput(diagnostic)
      : undefined;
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
    diagnostic = failure.trim().replace(/(?:\r?\n[ \t]+at [^\r\n]+:\d+\)?)+$/u, "");
  }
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
      .at(-1) === expectedPath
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

export const QA_READ_EVIDENCE_PREFIX =
  "Protocol note: I reviewed the requested material. Evidence snippet: ";
export const QA_SEEDED_READ_REPORT = `Worked:\n- Read seeded QA material.\n- Expanded the report structure.\nFailed:\n- None observed in mock mode.\nBlocked:\n- No live provider evidence in this lane.\nFollow-up:\n- Re-run with a real model for qualitative coverage.`;
export const QA_SOURCE_READ_REPORT = [
  "Worked:",
  "- Read all three seeded files: repo/qa/scenarios/index.yaml, repo/extensions/qa-lab/src/suite.ts, and repo/contributing/help/testing.md.",
  "- Extra QA scenario candidates: config restart capability flip and image generation roundtrip.",
  "Failed:",
  "- None observed in mock mode.",
  "Blocked:",
  "- No live provider evidence in this lane.",
  "Follow-up:",
  "- Re-run with a real model for qualitative coverage.",
].join("\n");

export const QA_MODEL_SWITCH_MISSION =
  "QA mission: understand this OpenClaw repo from source + docs before acting.";

function modelSwitchAnswerCodes(turn: { text: string; phase?: unknown }) {
  if (turn.phase !== undefined && turn.phase !== null && turn.phase !== "final_answer") {
    return { read: [], mentioned: [] };
  }
  const summary = turn.text.split(QA_MODEL_SWITCH_MISSION)[1]?.trim();
  if (summary && /^[a-f0-9-]+(?: [a-f0-9-]+)?$/u.test(summary)) {
    const read = summary.split(" ");
    return { read, mentioned: read };
  }
  const mentioned: string[] = [];
  const read: string[] = [];
  for (const [match, label, field] of turn.text.matchAll(
    /\b(?:read code(?: (?:is|was))?|(?:re)?read (?:returned|produced|yielded)|file (?:now )?(?:contains|reads)):?\s+[`*]*([a-f0-9]+(?:-[a-f0-9]+)+)\b|(?:\b(id\b(?:\s+(?:is|was)\b)?\s*[:=]?|[\w.-]+\s*[:=])\s*[`*]*)?\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/giu,
  )) {
    if (!field) {
      mentioned.push(label ?? match);
    }
    if (label) {
      read.push(label);
    }
  }
  return { read, mentioned };
}

function scenarioInstruction(text: string) {
  return text.trim().replace(/^\[System\]\s*/u, "");
}

function projectedToolResult(text: string) {
  return /^tool result(?:: ([^\n]+?))? \(([^)]+)\)\n([\s\S]*)$/u.exec(text);
}

function priorReadCodes(history: ReturnType<typeof scenarioHistory>, findPlan?: FindMockToolPlan) {
  let firstAnswer: string[] = [];
  const owned: string[] = [];
  const receipts: string[] = [];
  for (const turn of history) {
    if (turn.role === "user") {
      if (turn.text.includes("QA_MODEL_SWITCH.md") || /tool continuity check/i.test(turn.text)) {
        break;
      }
      if (!classifyScenarioContinuation(scenarioInstruction(turn.text))) {
        firstAnswer = [];
        receipts.length = 0;
        owned.length = 0;
      }
    } else if (turn.role === "assistant" && !("leadsToolCall" in turn && turn.leadsToolCall)) {
      const { read, mentioned } = modelSwitchAnswerCodes(turn);
      const answer = read.length ? read : mentioned;
      if (answer.length) {
        firstAnswer = answer.toReversed();
        receipts.length = 0;
        owned.length = 0;
      }
    } else if (turn.role === "toolResult") {
      const callId = "callId" in turn ? turn.callId : projectedToolResult(turn.text)?.[1];
      const plan = callId ? findPlan?.(callId) : undefined;
      if (
        plan &&
        (plan.plannedToolName !== "read" || plan.plannedToolArgs?.path !== "QA_MODEL_SWITCH.md")
      ) {
        continue;
      }
      for (const match of [...turn.text.matchAll(/Read code: ([a-f0-9-]+)/gu)].toReversed()) {
        if (match[1]) {
          (plan ? owned : receipts).push(match[1]);
        }
      }
    }
  }
  const candidates = owned.length ? owned : receipts;
  if (firstAnswer.length === 0) {
    return candidates;
  }
  const confirmed = candidates.filter((code) => firstAnswer.includes(code));
  return confirmed.length ? confirmed : firstAnswer;
}

export function resolveActiveScenarioTask(
  input: ResponsesInputItem[],
  findPlan?: FindMockToolPlan,
  boundary?: ScenarioTaskBoundary & Pick<MockToolPlan, "readReply">,
) {
  let imageHandled = false;
  let retryUnexecutedCall = false;
  let projectedReadError: string | null | undefined;
  let pastReadRetry = false;
  let readAnswered = false;
  let answerCodes: string[] = [];
  let readCodes: string[] = [];
  const history = scenarioHistory(input, boundary);
  for (const turn of history) {
    const { role, text } = turn;
    if (role === "assistant") {
      const phase = "phase" in turn ? turn.phase : undefined;
      if (
        !retryUnexecutedCall &&
        !("leadsToolCall" in turn && turn.leadsToolCall) &&
        (phase === undefined || phase === null || phase === "final_answer")
      ) {
        if (!answerCodes.length) {
          const answer = modelSwitchAnswerCodes(turn);
          answerCodes = answer.mentioned;
          readCodes = answer.read;
        }
        readAnswered ||=
          (answerCodes.length > 0 &&
            (text.includes(QA_MODEL_SWITCH_MISSION) || /^Read code: /mu.test(text))) ||
          (text.startsWith(QA_READ_EVIDENCE_PREFIX) &&
            text.length > QA_READ_EVIDENCE_PREFIX.length) ||
          text === QA_SEEDED_READ_REPORT ||
          text === QA_SOURCE_READ_REPORT;
      }
      imageHandled ||=
        text.startsWith(QA_IMAGE_GENERATION_SUCCESS) ||
        /^Background image generation started\./imu.test(text) ||
        (!retryUnexecutedCall &&
          /^(?:I (?:have )?)?(?:generated and )?delivered(?:[.!]$| (?:the|your) (?:requested |generated |lighthouse )?image\b)/iu.test(
            text,
          ));
    } else if (role === "toolResult" && !("direct" in turn)) {
      const [, callId, name, output] = projectedToolResult(text) ?? [];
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
      const instruction = scenarioInstruction(text);
      const continuation = classifyScenarioContinuation(instruction);
      pastReadRetry ||= /^retry[.!?]?$/iu.test(instruction);
      retryUnexecutedCall ||= continuation === "tool-retry";
      if (!continuation) {
        const seededRead = text.includes("QA_MODEL_SWITCH.md");
        const handoff = /tool continuity check/i.test(text);
        const previous = seededRead || handoff ? priorReadCodes(history, findPlan) : undefined;
        const requiredCode = handoff ? previous?.[0] : undefined;
        return {
          prompt: text,
          readAnswered:
            previous && (seededRead || previous.length > 0)
              ? (!requiredCode || answerCodes.includes(requiredCode)) &&
                (handoff ? readCodes : answerCodes).some((code) => !previous.includes(code))
              : readAnswered,
          priorReadCodes: previous,
          handoff,
          failedReadMarker: QA_FAILED_READ_PROMPT_RE.test(text)
            ? (extractExactMarkerDirective(text) ??
              extractExactReplyDirective(text) ??
              "QA-FAILED-TOOL-FINALIZED-OK")
            : undefined,
          userItem: "item" in turn ? turn.item : undefined,
          startsTask: "currentUser" in turn && turn.currentUser,
          beforeUnanchoredReceipt:
            "beforeUnanchoredReceipt" in turn && turn.beforeUnanchoredReceipt,
          projectedReadError,
          requestsImage: !imageHandled && QA_IMAGE_GENERATION_PROMPT_RE.test(text),
        };
      }
    }
  }
  return {
    prompt: undefined,
    startsTask: false,
    beforeUnanchoredReceipt: false,
    projectedReadError: undefined,
    requestsImage: false,
    ...boundary?.readReply,
  };
}
