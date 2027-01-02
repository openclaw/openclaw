import { markReplyPayloadForSourceSuppressionDelivery } from "../../auto-reply/reply-payload.js";
import { runWithQuestionChannelDeliveries } from "../../infra/question-channel-runtime.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { stripMarkdown } from "../../shared/text/strip-markdown.js";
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
  delivery: QuestionDeliveryParams & {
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
type QuestionDeliveryParams = PromptDeliveryParams & Pick<EmbeddedRunAttemptParams, "onToolResult">;

export function emptyAgentHarnessUserInputAnswers(): AgentHarnessUserInputAnswers {
  return { answers: {} };
}

export function formatAgentHarnessUserInputPrompt(
  questions: readonly AgentHarnessUserInputQuestion[],
  options: AgentHarnessUserInputPromptOptions = {},
): string {
  return formatUserInputPrompt(questions, options);
}

function formatUserInputPrompt(
  questions: readonly AgentHarnessUserInputQuestion[],
  options: AgentHarnessUserInputPromptOptions,
  labelWord?: string,
): string {
  const formatText = options.formatText ?? ((text: string) => text);
  const lines = [options.intro ?? "Agent needs input:"];
  questions.forEach((question, index) => {
    const label = labelWord ? `${labelWord} ${index + 1}:` : `${index + 1}.`;
    const prefix = questions.length > 1 ? `${label} ` : "";
    lines.push(
      "",
      `${prefix}${formatText(question.header)}`,
      formatQuestionText(question, formatText),
    );
    if (question.isSecret) {
      lines.push(
        options.secretWarning ?? "This channel may show your reply to other participants.",
      );
    }
    if (labelWord && question.options?.length && hasNumberedList(question)) {
      lines.push("", "Options:");
    }
    lines.push(...formatOptions(question, labelWord, formatText));
    if (question.isOther) {
      lines.push(options.otherLabel ?? "Other: reply with your own answer.");
    }
  });
  return lines.join("\n");
}

function flatten(text: string): string {
  return text.replace(/[ \t]*(?:\r\n?|\n)[ \t]*/g, " ⏎ ");
}

function toShownText(text: string): string {
  const inline = stripMarkdown(`x ${flatten(text)}`, { linkStyle: "label" });
  return inline.slice(2).trim().toLowerCase();
}

function listFlattenedTexts(
  { options }: AgentHarnessUserInputQuestion,
  labelWord: string | undefined,
): string[] {
  return (labelWord ? (options ?? []) : [])
    .filter(({ label, description }) => /[\r\n]/.test(`${label}${description ?? ""}`))
    .map(({ label, description }) =>
      /[\r\n]/.test(label)
        ? toShownText(label).replace(/\s+\(recommended\)$/u, "")
        : toShownText(`${label} - ${description}`),
    );
}

function formatOptions(
  question: AgentHarnessUserInputQuestion,
  labelWord: string | undefined,
  formatText: (text: string) => string,
): string[] {
  const format = labelWord ? (text: string) => formatText(flatten(text)) : formatText;
  return (question.options ?? []).map(
    ({ label, description }, index) =>
      `${index + 1}. ${format(label)}${description ? ` - ${format(description)}` : ""}`,
  );
}

function hasNumberedList(question: AgentHarnessUserInputQuestion): boolean {
  return /^[ \t]*\d+\.(?:[ \t]|$)/m.test(`${question.header}\n${question.question}`);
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
  const labelWord = questionLabelWord(params.questions);
  const optionLines = labelWord
    ? [
        ...(hasNumberedList(question) ? ["Options:"] : []),
        ...formatOptions(question, labelWord, formatText),
      ]
    : options.map(
        (option) =>
          `- ${formatText(option.label)}${option.description ? `: ${formatText(option.description)}` : ""}`,
      );
  const optionGuidance = [...optionLines, "", questionReplyGuidance(params.questions)].join("\n");
  const prompt = formatQuestionText(question, formatText);
  const message = params.message;
  return {
    blocks: [
      {
        type: "text",
        text:
          message && message !== question.question ? `${formatText(message)}\n\n${prompt}` : prompt,
      },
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
  const prompt = formatUserInputPrompt(
    params.questions,
    params.options ?? {},
    questionLabelWord(params.questions),
  );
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

export function questionReplyGuidance(questions: readonly AgentHarnessUserInputQuestion[]): string {
  const guidance = formatReplyGuidance(questions);
  const labelWord = questionLabelWord(questions);
  return questions.some((question) => listFlattenedTexts(question, labelWord).length > 0)
    ? `Choose options shown with ⏎ by number. ${guidance}`
    : guidance;
}

function formatReplyGuidance(questions: readonly AgentHarnessUserInputQuestion[]): string {
  if (questions.length !== 1) {
    const labelWord = questionLabelWord(questions);
    return labelWord
      ? [
          "Use a declared option where choices are fixed. Reply with one line per question, such as:",
          ...questions.map(
            ({ options }, index) =>
              `${labelWord} ${index + 1}: ${options?.length ? "1" : "your answer"}`,
          ),
        ].join("\n")
      : "Reply by number or question id. Use a declared option where choices are fixed.";
  }
  const [question] = questions;
  if (!question || (question.options?.length ?? 0) === 0) {
    return "Reply with your answer.";
  }
  if (question.multiSelect) {
    return `Reply with comma-separated option numbers or text${question.isOther ? ", or your own answer" : ""}.`;
  }
  return question.isOther
    ? "Reply with the number, the option text, or your own answer."
    : "Reply with the number or option text.";
}

export async function deliverAgentHarnessQuestionPrompt(
  params: QuestionDeliveryParams,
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
  if (params.onToolResult) {
    await runWithQuestionChannelDeliveries([questionId], () => params.onToolResult?.(payload));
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

export function buildPendingQuestionAnswers(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
  isAskUser = false,
): AgentHarnessUserInputAnswers {
  const readText = isAskUser ? readAskUserAnswer : normalizeAgentHarnessUserInputAnswers;
  const labelWord = questionLabelWord(questions);
  const readAnswer: UserInputAnswerReader = (answer, question) => {
    const flattened = answer.includes("⏎") ? listFlattenedTexts(question, labelWord) : [];
    const isShown = [answer, ...splitChoices(answer, question)].some((part) =>
      flattened.includes(toShownText(part)),
    );
    const isQuoted =
      !isCompleteChoice(answer, question, readText) &&
      flattened.some((text) => toShownText(answer).includes(text));
    return isShown || isQuoted ? [] : readText(answer, question);
  };
  const labeled = readLabeledReply(questions, inputText, readAnswer);
  return labeled
    ? {
        answers: Object.fromEntries(
          questions.map(({ id }, index) => [id, { answers: labeled[index] ?? [] }]),
        ),
      }
    : readUserInputAnswers(questions, inputText, readAnswer);
}

type UserInputAnswerReader = (answer: string, question: AgentHarnessUserInputQuestion) => string[];

function readUserInputAnswers(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
  readAnswer: UserInputAnswerReader,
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

  const keyed = parseKeyedAnswers(inputText);
  const fallbackLines = inputText.split(/\r?\n/).map((line) => line.trim());
  questions.forEach((question, index) => {
    const key =
      keyed.get(question.id.toLowerCase()) ??
      keyed.get(question.header.toLowerCase()) ??
      keyed.get(question.question.toLowerCase()) ??
      keyed.get(String(index + 1));
    const answer = key ?? fallbackLines[index] ?? "";
    answers[question.id] = {
      answers: answer ? readAnswer(answer, question) : [],
    };
  });
  return { answers };
}

function questionLabelWord(
  questions: readonly AgentHarnessUserInputQuestion[],
  word = "Question",
): string | undefined {
  if (questions.some(({ presentation, allowEmpty }) => presentation === "form" || allowEmpty)) {
    return undefined;
  }
  const taken = new RegExp(`^\\s*${word}\\s+\\d`, "i");
  return authoredTexts(questions).some((text) => taken.test(text))
    ? questionLabelWord(questions, `Numbered ${word.toLowerCase()}`)
    : word;
}

function authoredTexts(questions: readonly AgentHarnessUserInputQuestion[]): string[] {
  return questions.flatMap(({ id, header, question, options }) => [
    id,
    header,
    question,
    ...(options ?? []).flatMap(({ label, value }) => [label, value ?? ""]),
  ]);
}

const NUMBERED_LINE = /^(\d+)\.(?:\s+(.+))?$/s;

function readLabeledReply(
  questions: readonly AgentHarnessUserInputQuestion[],
  inputText: string,
  readAnswer: UserInputAnswerReader,
): string[][] | undefined {
  const labelWord = questionLabelWord(questions);
  if (!labelWord || questions.length < 2) {
    return undefined;
  }
  const label = new RegExp(`^${labelWord}\\s+(\\d+)\\s*(?:[:=-]|\\.(?=\\s|$))\\s*(.*)$`, "is");
  const lines = inputText.split(/\r?\n/).flatMap((line) => line.trim() || []);
  const labels = lines.map((line) => line.match(label));
  if (!labels.some(Boolean)) {
    if (!lines.every((line) => NUMBERED_LINE.test(line))) {
      return undefined;
    }
    const { answers } = readUserInputAnswers(questions, inputText, readAnswer);
    const read = questions.map(({ id }) => answers[id]?.answers ?? []);
    return isCompleteReply(questions, lines, read, readAnswer) ? read : questions.map(() => []);
  }
  const isClear = labels.every((match) => match && questions[Number(match[1]) - 1]);
  return questions.map((question, index) => {
    const [match, repeated] = labels.filter((entry) => Number(entry?.[1]) === index + 1);
    return isClear && match?.[2] && !repeated ? readAnswer(match[2], question) : [];
  });
}

function splitChoices(text: string, { multiSelect }: AgentHarnessUserInputQuestion): string[] {
  return multiSelect ? text.split(/[,;]/u).filter((part) => part.trim()) : [];
}

function isCompleteChoice(
  text: string,
  question: AgentHarnessUserInputQuestion,
  readAnswer: UserInputAnswerReader,
): boolean {
  const isChoice = (part: string) => {
    const [answer] = readAnswer(part, { ...question, multiSelect: false });
    return question.options?.some(({ label, value }) => (value ?? label) === answer) ?? false;
  };
  const parts = splitChoices(text, question);
  return isChoice(text) || (parts.length > 0 && parts.every(isChoice));
}

function isCompleteReply(
  questions: readonly AgentHarnessUserInputQuestion[],
  lines: readonly string[],
  read: readonly string[][],
  readAnswer: UserInputAnswerReader,
): boolean {
  if (lines.length !== questions.length) {
    return false;
  }
  if (
    questions.every(({ options }) => !options?.length) &&
    lines.every((line, index) => {
      const match = line.match(NUMBERED_LINE);
      return Number(match?.[1]) === index + 1 && match?.[2];
    })
  ) {
    return true;
  }
  const rows = questions.flatMap(({ options }, index) => {
    const [, number, text = ""] = lines[index]?.match(NUMBERED_LINE) ?? [];
    const option = options?.[Number(number) - 1];
    const isRow =
      option &&
      [option.label, `${option.label} - ${option.description}`].some(
        (shown) => toShownText(shown) === toShownText(text),
      );
    return isRow ? [[option.value ?? option.label]] : [];
  });
  if (rows.length === questions.length && JSON.stringify(rows) !== JSON.stringify(read)) {
    return false;
  }
  const areChoices = questions.every((question, index) =>
    isCompleteChoice(lines[index] ?? "", question, readAnswer),
  );
  if (areChoices) {
    const choices = questions.map((question, index) => readAnswer(lines[index] ?? "", question));
    return JSON.stringify(choices) === JSON.stringify(read);
  }
  const keys = lines.flatMap((line) => [...parseKeyedAnswers(line).keys()]);
  const matches = questions.map(({ id, header, question }) =>
    keys.filter((key) => [id, header, question].some((heading) => heading.toLowerCase() === key)),
  );
  return (
    matches.every((found) => found.length === 1) && new Set(matches.flat()).size === lines.length
  );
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
  const matchOption = (text: string) =>
    normalizeAgentHarnessUserInputOption(text, question) ?? matchRecommendedOption(text, question);
  if (question.multiSelect && !normalizeAgentHarnessUserInputOption(answer, question)) {
    const picked = answer
      .split(/[,;\n]/u)
      .filter((part) => part.trim())
      .map(matchOption);
    if (picked.every((option) => option !== undefined)) {
      return [...new Set(picked)];
    }
  }
  const value = matchOption(answer) ?? normalizeAgentHarnessUserInputAnswer(answer, question);
  return value ? [value] : [];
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

function parseKeyedAnswers(inputText: string): Map<string, string> {
  const answers = new Map<string, string>();
  for (const line of inputText.split(/\r?\n/)) {
    const match = line.match(/^\s*([^:=-]+?)\s*[:=-]\s*(.+?)\s*$/);
    if (!match) {
      continue;
    }
    const key = match[1]?.trim().toLowerCase();
    const value = match[2]?.trim();
    if (key && value) {
      answers.set(key, value);
    }
  }
  return answers;
}
