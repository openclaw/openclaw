import { markReplyPayloadForSourceSuppressionDelivery } from "../../auto-reply/reply-payload.js";
import { runWithQuestionChannelDeliveries } from "../../infra/question-channel-runtime.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import type {
  AgentHarnessQuestionGatewayCall,
  AgentQuestionDispatcher,
} from "./gateway-question-dispatch.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import type {
  AgentHarnessUserInputAnswers,
  AgentHarnessUserInputQuestion,
} from "./user-input-types.js";

export type AgentHarnessUserInputPromptOptions = {
  intro?: string;
  message?: string;
  formatText?: (text: string) => string;
  secretWarning?: string;
  otherLabel?: string;
  presentation?: MessagePresentation;
};

export type RunAgentHarnessGatewayQuestionParams = {
  questions: readonly AgentHarnessUserInputQuestion[];
  sessionKey: string;
  agentId?: string;
  runId?: string;
  timeoutMs: number;
  gatewayCall?: AgentHarnessQuestionGatewayCall | AgentQuestionDispatcher;
  delivery: Pick<EmbeddedRunAttemptParams, "onBlockReply" | "onPartialReply"> & {
    hostCapabilities?: AgentHarnessHostCapabilities;
    channelAnswerScope?: string;
  };
  promptOptions?: AgentHarnessUserInputPromptOptions;
  signal?: AbortSignal;
  questionId?: string;
};

type AgentHarnessQuestionPromptPayload = {
  text: string;
  presentation?: MessagePresentation;
  presentationTextMode?: "fallback";
  channelData: {
    askUser: { questionId: string; optionValues?: string[] };
  };
};

type PromptDeliveryParams = Pick<EmbeddedRunAttemptParams, "onBlockReply" | "onPartialReply">;

export function emptyAgentHarnessUserInputAnswers(): AgentHarnessUserInputAnswers {
  return { answers: {} };
}

export function formatAgentHarnessUserInputPrompt(
  questions: readonly AgentHarnessUserInputQuestion[],
  options: AgentHarnessUserInputPromptOptions = {},
): string {
  const formatText = options.formatText ?? ((text: string) => text);
  const lines = [options.intro ?? "Agent needs input:"];
  questions.forEach((question, index) => {
    const prefix = questions.length > 1 ? `Question ${index + 1}: ` : "";
    const heading = `${prefix}${formatText(question.header)}\n${formatQuestionText(question, formatText)}`;
    lines.push("", heading);
    if (question.isSecret) {
      lines.push(
        options.secretWarning ?? "This channel may show your reply to other participants.",
      );
    }
    lines.push(...formatNumberedOptions(question, formatText, heading));
    if (question.isOther) {
      lines.push(options.otherLabel ?? "Other: reply with your own answer.");
    }
  });
  return lines.join("\n");
}

function formatNumberedOptions(
  question: AgentHarnessUserInputQuestion,
  formatText: (text: string) => string,
  precedingText: string,
): string[] {
  const options = (question.options ?? []).map(
    (option, index) =>
      `${index + 1}. ${formatText(option.label)}${
        option.description ? ` - ${formatText(option.description)}` : ""
      }`,
  );
  // Markdown continues a numbered list across blank lines, which would renumber the options.
  return options.length > 0 && /^[ \t]*\d+\.[ \t]/mu.test(precedingText)
    ? ["", "Options:", ...options]
    : options;
}

function formatQuestionText(
  question: AgentHarnessUserInputQuestion,
  formatText: (text: string) => string,
): string {
  const literalUrl = /[\s<>@`[\]()*~|]/u.test(question.url ?? " ") ? undefined : question.url;
  return question.question
    .split("\n")
    .map((line) => (line.trim() && line !== literalUrl ? formatText(line) : line))
    .join("\n");
}

export async function deliverAgentHarnessUserInputPrompt(
  params: PromptDeliveryParams,
  questions: readonly AgentHarnessUserInputQuestion[],
  options: AgentHarnessUserInputPromptOptions = {},
): Promise<void> {
  const text = formatAgentHarnessUserInputPrompt(questions, options);
  if (params.onBlockReply) {
    await params.onBlockReply(
      markReplyPayloadForSourceSuppressionDelivery({ text, presentation: options.presentation }),
    );
    return;
  }
  await params.onPartialReply?.({ text });
}

function buildAgentHarnessQuestionPresentation(params: {
  questionId: string;
  questions: readonly AgentHarnessUserInputQuestion[];
  message?: string;
  formatText?: (text: string) => string;
}): MessagePresentation | undefined {
  if (params.questions.length !== 1) {
    return undefined;
  }
  const [question] = params.questions;
  const options = question?.options ?? [];
  const formatText = params.formatText ?? ((text: string) => text);
  if (!question || question.multiSelect || question.isSecret || options.length === 0) {
    return undefined;
  }
  const prompt = formatQuestionText(question, formatText);
  const message = params.message;
  const promptText =
    message && message !== question.question ? `${formatText(message)}\n\n${prompt}` : prompt;
  const optionGuidance = [
    ...formatNumberedOptions(question, formatText, promptText),
    "",
    questionReplyGuidance(params.questions),
  ]
    .join("\n")
    .trimStart();
  return {
    blocks: [
      { type: "text", text: promptText },
      { type: "text", text: optionGuidance },
      {
        type: "buttons",
        buttons: [
          ...(question.url
            ? [{ label: "Open link", action: { type: "url" as const, url: question.url } }]
            : []),
          ...options.map((option) => ({
            label: formatText(option.label),
            action: {
              type: "question" as const,
              questionId: params.questionId,
              optionValue: option.value ?? option.label,
            },
          })),
          ...(question.isOther
            ? [
                {
                  label: "Other…",
                  action: {
                    type: "question" as const,
                    questionId: params.questionId,
                    intent: "custom-input" as const,
                  },
                },
              ]
            : []),
        ],
      },
    ],
  };
}

export function buildAgentHarnessQuestionPromptPayload(params: {
  questionId: string;
  questions: readonly AgentHarnessUserInputQuestion[];
  options?: AgentHarnessUserInputPromptOptions;
}): AgentHarnessQuestionPromptPayload {
  const prompt = formatAgentHarnessUserInputPrompt(params.questions, params.options);
  const presentation =
    params.options?.presentation ??
    buildAgentHarnessQuestionPresentation({
      ...params,
      message: params.options?.message,
      formatText: params.options?.formatText,
    });
  const [question] = params.questions;
  const candidateOptionValues =
    params.questions.length === 1 && question && !question.multiSelect && !question.isSecret
      ? (question.options?.map((option) => option.value ?? option.label) ?? [])
      : [];
  const normalizedOptionValues = candidateOptionValues.map((option) => option.trim().toLowerCase());
  const optionValues =
    candidateOptionValues.length >= 2 &&
    candidateOptionValues.length <= 4 &&
    normalizedOptionValues.every(Boolean) &&
    new Set(normalizedOptionValues).size === candidateOptionValues.length
      ? candidateOptionValues
      : undefined;
  return markReplyPayloadForSourceSuppressionDelivery({
    text: `${prompt}\n\n${questionReplyGuidance(params.questions)}`,
    ...(presentation ? { presentation, presentationTextMode: "fallback" as const } : {}),
    channelData: {
      askUser: { questionId: params.questionId, ...(optionValues ? { optionValues } : {}) },
    },
  });
}

function questionReplyGuidance(questions: readonly AgentHarnessUserInputQuestion[]): string {
  if (questions.length !== 1) {
    return "Reply by number or question id. Use a declared option where choices are fixed.";
  }
  const [question] = questions;
  if (!question || (question.options?.length ?? 0) === 0) {
    return "Reply with your answer.";
  }
  if (question.multiSelect) {
    return "Reply with comma-separated option numbers or text, or your own answer.";
  }
  return question.isOther
    ? "Reply with the number, the option text, or your own answer."
    : "Reply with the number or option text.";
}

export async function deliverAgentHarnessQuestionPrompt(
  params: PromptDeliveryParams,
  questionId: string,
  questions: readonly AgentHarnessUserInputQuestion[],
  options?: AgentHarnessUserInputPromptOptions,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const payload = buildAgentHarnessQuestionPromptPayload({ questionId, questions, options });
  if (params.onBlockReply) {
    await runWithQuestionChannelDeliveries([questionId], () =>
      params.onBlockReply?.(payload, {
        ...(signal ? { abortSignal: signal } : {}),
        deliveryIntentId: `block-reply:v1:agent-question:${questionId}`,
      }),
    );
    return;
  }
  signal?.throwIfAborted();
  await params.onPartialReply?.({ text: payload.text });
}

export function buildAgentHarnessUserInputAnswers(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
): AgentHarnessUserInputAnswers {
  return readUserInputAnswers(questions, inputText, normalizeAgentHarnessUserInputAnswers);
}

export function buildAskUserAnswers(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
): AgentHarnessUserInputAnswers {
  return readUserInputAnswers(questions, inputText, readAskUserAnswer);
}

function readUserInputAnswers(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
  readAnswer: (answer: string, question: AgentHarnessUserInputQuestion) => string[],
): AgentHarnessUserInputAnswers {
  const answers: AgentHarnessUserInputAnswers["answers"] = {};
  if (questions.length === 1) {
    const question = questions[0];
    if (question) {
      answers[question.id] = {
        answers: readAnswer(inputText, question),
      };
    }
    return { answers };
  }

  const lines = inputText.split(/\r?\n/).map((line) => line.trim());
  const named = lines.map((line) => readNamedLine(questions, line));
  const namedQuestions = new Set(named.map((line) => line?.index));
  const replies = lines.flatMap((line, index): ReplyLine[] => {
    const reply = named[index] ?? readOptionLine(questions, line, index);
    if (reply) {
      return [reply];
    }
    const numbered = readNumberedLine(questions, line, index, namedQuestions);
    return numbered.length > 0 ? numbered : [{ index, rank: 5, value: line }];
  });
  questions.forEach((question, index) => {
    const own = replies.filter((reply) => reply.index === index);
    const rank = Math.min(...own.map((reply) => reply.rank));
    const answer = own.findLast((reply) => reply.rank === rank)?.value;
    answers[question.id] = {
      answers: answer ? readAnswer(answer, question) : [],
    };
  });
  return { answers };
}

function normalizeAgentHarnessUserInputAnswers(
  answer: string,
  question: AgentHarnessUserInputQuestion,
): string[] {
  if (!question.multiSelect) {
    const normalized = normalizeAgentHarnessUserInputAnswer(answer, question);
    return normalized ? [normalized] : [];
  }
  const declaredAnswer = normalizeAgentHarnessUserInputOption(answer, question);
  if (declaredAnswer) {
    return [declaredAnswer];
  }
  const normalized = answer
    .split(question.answerFormat === "lines" ? /\r?\n/u : /[,;\n]/u)
    .map((part) => normalizeAgentHarnessUserInputAnswer(part, question))
    .filter((part): part is string => Boolean(part));
  return question.presentation === "form" ? normalized : [...new Set(normalized)];
}

export function normalizeAgentHarnessUserInputAnswer(
  answer: string,
  question: AgentHarnessUserInputQuestion,
): string | undefined {
  const trimmed = question.presentation === "form" ? answer : answer.trim();
  const declaredAnswer = normalizeAgentHarnessUserInputOption(trimmed, question);
  if (declaredAnswer) {
    return declaredAnswer;
  }
  if ((question.options?.length ?? 0) > 0 && !question.isOther) {
    return undefined;
  }
  return trimmed || undefined;
}

function normalizeAgentHarnessUserInputOption(
  answer: string,
  question: AgentHarnessUserInputQuestion,
): string | undefined {
  const trimmed = answer.trim();
  const options = question.options ?? [];
  const optionIndex = /^\d+$/.test(trimmed) ? Number(trimmed) - 1 : -1;
  const indexed = optionIndex >= 0 ? options[optionIndex] : undefined;
  const selected =
    indexed ||
    options.find(
      (option) =>
        option.value === answer ||
        ((!question.isOther || option.value === undefined) &&
          option.label.toLowerCase() === trimmed.toLowerCase()),
    );
  return selected ? (selected.value ?? selected.label) : undefined;
}

function readAskUserAnswer(answer: string, question: AgentHarnessUserInputQuestion): string[] {
  const declared = matchDeclaredOptions(answer, question);
  if (declared) {
    return declared;
  }
  const value = normalizeAgentHarnessUserInputAnswer(answer, question);
  return value ? [value] : [];
}

function matchDeclaredOptions(
  answer: string,
  question: AgentHarnessUserInputQuestion,
): string[] | undefined {
  const exact = normalizeAgentHarnessUserInputOption(answer, question);
  if (exact) {
    return [exact];
  }
  if (question.multiSelect) {
    const picked = answer
      .split(/[,;\n]/u)
      .filter((part) => part.trim())
      .map(
        (part) =>
          normalizeAgentHarnessUserInputOption(part, question) ??
          matchRecommendedOption(part, question),
      );
    if (picked.every((option) => option !== undefined)) {
      return [...new Set(picked)];
    }
  }
  const recommended = matchRecommendedOption(answer, question);
  return recommended ? [recommended] : undefined;
}

function matchRecommendedOption(
  answer: string,
  question: AgentHarnessUserInputQuestion,
): string | undefined {
  const typed = answer.trim().toLowerCase();
  return question.options?.find(
    (option) => option.label.toLowerCase().replace(/\s+\(recommended\)$/u, "") === typed,
  )?.label;
}

// Each reply line answers at most one question. The lowest rank wins: id, header, question text,
// declared option, question number, position.
type ReplyLine = { index: number; rank: number; value: string };

function readNamedLine(
  questions: readonly AgentHarnessUserInputQuestion[],
  line: string,
): ReplyLine | undefined {
  const match = line.match(/^([^:=-]+?)\s*[:=-]\s*(.+)$/);
  const name = findNamedQuestion(questions, match?.[1]);
  return name && match?.[2] ? { ...name, value: match[2] } : undefined;
}

function findNamedQuestion(
  questions: readonly AgentHarnessUserInputQuestion[],
  name: string | undefined,
): Pick<ReplyLine, "index" | "rank"> | undefined {
  const key = name?.toLowerCase();
  for (const [rank, field] of (["id", "header", "question"] as const).entries()) {
    const index = questions.findIndex((question) => question[field].toLowerCase() === key);
    if (index >= 0) {
      return { index, rank };
    }
  }
  return undefined;
}

function readOptionLine(
  questions: readonly AgentHarnessUserInputQuestion[],
  line: string,
  index: number,
): ReplyLine | undefined {
  const question = questions[index];
  return question && matchDeclaredOptions(line, question)
    ? { index, rank: 3, value: line }
    : undefined;
}

function readNumberedLine(
  questions: readonly AgentHarnessUserInputQuestion[],
  line: string,
  position: number,
  namedQuestions: ReadonlySet<number | undefined>,
): ReplyLine[] {
  const match = line.match(/^(question\s+)?(\d+)(\.(?=\s|$)|\s*[:=-])\s*(.*)$/i);
  if (!match) {
    return [];
  }
  const [, label = "", number = "", separator, value = ""] = match;
  const named = findNamedQuestion(questions, `${label}${number}`)?.index;
  const target = named ?? questions.findIndex((_, index) => String(index + 1) === number);
  if (!label && named === undefined && separator === ".") {
    return readDottedLine(questions, { number, value, position, target });
  }
  // "2-day" may be plain text, so a bare "2:" or "2-" yields to a line that names the question.
  if (target < 0 || (!label && separator !== "." && (!value || namedQuestions.has(target)))) {
    return [];
  }
  return [{ index: target, rank: 4, value }];
}

// "2. Deny" can be an answer to question 2 or a copy of option 2 as the prompt shows it.
function readDottedLine(
  questions: readonly AgentHarnessUserInputQuestion[],
  line: { number: string; value: string; position: number; target: number },
): ReplyLine[] {
  const { number, value, position, target } = line;
  const shown = questions.flatMap((candidate, index) =>
    showsOption(candidate, number, value) ? [index] : [],
  );
  const question = questions[target];
  const answersTarget =
    shown.includes(target) || Boolean(question && matchDeclaredOptions(value, question));
  if (shown.includes(position) && (position === target || !answersTarget)) {
    return [{ index: position, rank: 4, value: number }];
  }
  if (target < 0) {
    return [];
  }
  const conflicts =
    position === target
      ? []
      : shown.filter((index) => index !== target && (index === position || !answersTarget));
  if (conflicts.length > 0) {
    // Empty values also clear earlier answers, so the prompt stays open instead of guessing.
    return [target, ...conflicts].map((index) => ({ index, rank: 4, value: "" }));
  }
  return [{ index: target, rank: 4, value: shown.includes(target) ? number : value }];
}

function showsOption(
  question: AgentHarnessUserInputQuestion,
  number: string,
  text: string,
): boolean {
  const option = question.options?.[Number(number) - 1];
  return (
    option !== undefined &&
    (matchRecommendedOption(text, { ...question, options: [option] }) !== undefined ||
      text.toLowerCase() === `${option.label} - ${option.description ?? ""}`.toLowerCase())
  );
}
