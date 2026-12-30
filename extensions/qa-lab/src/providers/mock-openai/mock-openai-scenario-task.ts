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
  hasReceiptError,
  parseCodeModeOutput,
  parseNativeCodeModeOutput,
  parseToolOutputJson,
  scenarioHistory,
  scenarioPromptDigest,
  stringifyFunctionCallOutput,
  withoutCodeModeNotice,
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
    ? asOptionalRecord(parseToolOutputJson(native ? withoutCodeModeNotice(diagnostic) : diagnostic))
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

export function buildModelSwitchAnswer(
  handoff: boolean | undefined,
  previousCode: string | undefined,
  code: string | undefined,
) {
  const prefix =
    handoff && previousCode && code && previousCode !== code
      ? "Protocol note: model switch handoff confirmed. "
      : "";
  return `${prefix}${QA_MODEL_SWITCH_MISSION} ${previousCode ? `${previousCode} ` : ""}${code ?? ""}`.trim();
}

export function modelSwitchReadCode(text: string, plan?: MockToolPlan, raw?: unknown) {
  if (!text || (Array.isArray(raw) && raw.some(hasReceiptError))) {
    return undefined;
  }
  const native =
    plan?.plannedWireToolName === "exec"
      ? plan.codeModeExecSurface === "native"
      : !plan && text.startsWith("Script completed\n");
  const result = native
    ? parseNativeCodeModeOutput(
        Array.isArray(raw)
          ? raw
          : /^(Script completed\n(?:Wall time[^\n]*\n)?Output:\n)\s*([\s\S]+)$/u
              .exec(text)
              ?.slice(1),
      )
    : parseCodeModeOutput(text);
  if (result?.status !== "completed" || hasReceiptError(result) || hasReceiptError(result.value)) {
    return undefined;
  }
  const value = result.value;
  const detail = asOptionalRecord(value);
  const content = detail?.kind === "text" ? detail.content : value;
  return typeof content === "string" ? /^Read code: ([a-f0-9-]+)\b/u.exec(content)?.[1] : undefined;
}

function isModelSwitchRead(
  plan: NonNullable<ReturnType<FindMockToolPlan>>,
  name: string | undefined,
) {
  const wire = plan.matchedWait ? "wait" : (plan.plannedWireToolName ?? "read");
  return (
    plan.plannedToolName === "read" &&
    plan.plannedToolArgs?.path === "QA_MODEL_SWITCH.md" &&
    (!name || name === wire)
  );
}

type ModelSwitchReceipt = {
  code?: string;
  task?: MockToolPlan["readReply"];
  cursor: number;
  step: number;
};

function completedModelSwitchRead(
  answer: string,
  previous: string[],
  handoff: boolean,
  receipt: ModelSwitchReceipt | undefined,
) {
  const codes: readonly string[] = answer.match(/\b[a-f0-9]+(?:-[a-f0-9]+)+\b/gu) ?? [];
  const code = receipt === undefined ? codes.at(-1) : receipt.code;
  if (!code || previous.includes(code)) {
    return false;
  }
  const required = handoff ? previous[0] : undefined;
  if (handoff && !required) {
    return (
      !receipt?.task &&
      codes.length === 2 &&
      codes[0] !== code &&
      answer === buildModelSwitchAnswer(true, codes[0], code)
    );
  }
  if (required && !codes.includes(required)) {
    return false;
  }
  if (receipt) {
    return (
      codes.includes(code) &&
      (!receipt.task ||
        (receipt.task.handoff === handoff && receipt.task.priorReadCodes?.[0] === previous[0]))
    );
  }
  return (
    answer === buildModelSwitchAnswer(handoff, required, code) ||
    (!handoff && answer === `Read code: ${code}`)
  );
}

function priorModelSwitchAnswerCodes(turn: { text: string; phase?: unknown }) {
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
    /\bread code(?: (?:is|was))?:?\s+[`*]*([a-f0-9]+(?:-[a-f0-9]+)+)\b|(?:\b(id\b(?:\s+(?:is|was)\b)?\s*[:=]?|[\w.-]+\s*[:=])\s*[`*]*)?\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/giu,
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
      const { read, mentioned } = priorModelSwitchAnswerCodes(turn);
      const answer = read.length ? read : mentioned;
      if (answer.length) {
        firstAnswer = answer.toReversed();
        receipts.length = 0;
        owned.length = 0;
      }
    } else if (turn.role === "toolResult") {
      const direct = "direct" in turn;
      const [, callId, name, output] = direct
        ? [undefined, turn.callId, undefined, turn.text]
        : (projectedToolResult(turn.text) ?? []);
      const plan = callId ? findPlan?.(callId) : undefined;
      const catalogRead = name === "dispatch_action" && output?.startsWith("Read code: ");
      if (
        plan
          ? !isModelSwitchRead(plan, name)
          : name && !catalogRead && !["read", "exec", "wait"].includes(name)
      ) {
        continue;
      }
      const code = modelSwitchReadCode(output ?? "", plan, direct ? turn.rawOutput : undefined);
      if (code) {
        (plan ? owned : receipts).push(code);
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

function isReadReport(text: string) {
  return (
    (text.startsWith(QA_READ_EVIDENCE_PREFIX) && text.length > QA_READ_EVIDENCE_PREFIX.length) ||
    text === QA_SEEDED_READ_REPORT ||
    text === QA_SOURCE_READ_REPORT
  );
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
  let answer: string | undefined;
  let retryPrompt: string | undefined;
  let latestRequest = false;
  let readReceipt: ModelSwitchReceipt | undefined;
  const history = scenarioHistory(input, boundary, findPlan);
  for (const turn of history) {
    const { role, text } = turn;
    if (role === "assistant") {
      const phase = "phase" in turn ? turn.phase : undefined;
      if (
        !retryUnexecutedCall &&
        !("leadsToolCall" in turn && turn.leadsToolCall) &&
        (phase === undefined || phase === null || phase === "final_answer")
      ) {
        answer ??= text;
        readAnswered ||= isReadReport(text);
      }
      imageHandled ||=
        text.startsWith(QA_IMAGE_GENERATION_SUCCESS) ||
        /^Background image generation started\./imu.test(text) ||
        (!retryUnexecutedCall &&
          /^(?:I (?:have )?)?(?:generated and )?delivered(?:[.!]$| (?:the|your) (?:requested |generated |lighthouse )?image\b)/iu.test(
            text,
          ));
    } else if (role === "toolResult") {
      const direct = "direct" in turn;
      const [, callId, name, output] = direct
        ? [undefined, turn.callId, undefined, text]
        : (projectedToolResult(text) ?? []);
      if (answer !== undefined && callId) {
        const plan = findPlan?.(callId);
        if (plan && !plan.retired && isModelSwitchRead(plan, name)) {
          const cursor = plan.cursor ?? -1;
          const step = plan.matchedWait
            ? (plan.matchedWait.cursor ?? plan.waits?.indexOf(plan.matchedWait) ?? 0)
            : -1;
          if (
            !readReceipt ||
            cursor > readReceipt.cursor ||
            (cursor === readReceipt.cursor && step > readReceipt.step)
          ) {
            readReceipt = {
              cursor,
              step,
              task: plan.readReply,
              code: modelSwitchReadCode(output ?? "", plan, direct ? turn.rawOutput : undefined),
            };
          }
        }
      }
      if (direct) {
        continue;
      }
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
      if ("latestRequest" in turn && retryPrompt === undefined) {
        retryPrompt = text.trim();
        latestRequest = turn.latestRequest === true;
      }
      pastReadRetry ||= /^retry[.!?]?$/iu.test(instruction);
      retryUnexecutedCall ||= continuation === "tool-retry";
      if (!continuation) {
        const seededRead = text.includes("QA_MODEL_SWITCH.md");
        const handoff = /tool continuity check/i.test(text);
        const retained = seededRead || handoff ? priorReadCodes(history, findPlan) : undefined;
        const issued = readReceipt ? readReceipt.task : boundary?.readReply;
        const previous =
          handoff &&
          !retained?.length &&
          issued?.handoff &&
          issued.promptDigest === scenarioPromptDigest(text)
            ? (issued.priorReadCodes ?? retained)
            : retained;
        const answered = previous
          ? completedModelSwitchRead(answer ?? "", previous, handoff, readReceipt)
          : readAnswered;
        const readDelivery =
          answered &&
          answer &&
          (previous
            ? completedModelSwitchRead(answer, previous, handoff, undefined)
            : isReadReport(answer)) &&
          retryPrompt ===
            `[System] Your previous reply was not delivered because you did not call message(action=send). Your reply text was: "${answer}". If the user should see a reply, send it now with message(action=send). If no reply is needed, answer exactly NO_REPLY.`
            ? answer
            : undefined;
        return {
          prompt: text,
          readAnswered: answered,
          readDelivery,
          undeliveredRead: latestRequest ? readDelivery : undefined,
          retryingRead:
            latestRequest &&
            retryPrompt?.startsWith(
              "[System] Your previous reply was not delivered because you did not call message(action=send).",
            ),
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
