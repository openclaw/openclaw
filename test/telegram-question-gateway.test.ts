import { expectDefined } from "@openclaw/normalization-core";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { markdownToTelegramHtml, telegramOutbound } from "../extensions/telegram/api.js";
import { compileStructuredInputUrl } from "../src/agents/harness/structured-input.js";
import {
  buildAgentHarnessQuestionPromptPayload,
  buildPendingQuestionAnswers,
} from "../src/agents/harness/user-input-bridge.js";
import { QuestionManager } from "../src/gateway/question-manager.js";
import { createQuestionHandlers } from "../src/gateway/server-methods/question.js";
import { createSecretStoreWriteService } from "../src/gateway/server-methods/secrets.js";
import { callGatewayHandler } from "../src/gateway/server-methods/skills.test-helpers.js";
import { createTestGatewayScheduler } from "../src/test-utils/gateway-scheduler-clock.js";

type QuestionGatewayCall = { method: string; params?: Record<string, unknown> };
const questionId = "ask_0123456789abcdef0123456789abcdef";
const callback = (index: number) => `tgq1:${questionId}:${index}`;
type TelegramPresentation = {
  buttons?: Array<Array<{ text: string; url?: string; callback_data?: string }>>;
};

async function renderCard(payload: ReturnType<typeof buildAgentHarnessQuestionPromptPayload>) {
  return await telegramOutbound.renderPresentation?.({
    payload,
    presentation: expectDefined(payload.presentation, "portable question presentation"),
    ctx: { cfg: {}, to: "42", text: payload.text, payload },
  });
}

async function renderButtons(payload: ReturnType<typeof buildAgentHarnessQuestionPromptPayload>) {
  const rendered = await renderCard(payload);
  return (rendered?.channelData?.telegram as TelegramPresentation | undefined)?.buttons;
}

const questionGatewayTransport = vi.hoisted(() => ({
  dispatch: vi.fn<(request: QuestionGatewayCall) => Promise<unknown>>(async () => {
    throw new Error("expected the in-process question Gateway transport");
  }),
}));

vi.mock("../src/gateway/call.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/gateway/call.js")>();
  return {
    ...actual,
    callGateway: questionGatewayTransport.dispatch,
  };
});

afterEach(() => {
  questionGatewayTransport.dispatch.mockReset();
});

it("opens an external step with a URL button separate from completion callbacks", async () => {
  const url = "https://example.test/connect";
  const input = compileStructuredInputUrl({
    url,
    elicitationId: "connect",
    message: "Sign in to continue",
    fallbackMessage: "External step",
    protocolName: "MCP",
  });
  if (input.kind !== "ready" || input.plan.kind !== "url") {
    throw new Error("expected a URL question");
  }
  const payload = buildAgentHarnessQuestionPromptPayload({
    questionId,
    questions: [input.plan.question],
  });
  expect((await renderButtons(payload))?.flat()).toEqual([
    { text: "Open link", url },
    { text: "I've completed this step", callback_data: callback(0) },
    { text: "Decline", callback_data: callback(1) },
  ]);
  expect(payload.text).toContain(url);
});

it("shows the option numbers the reader accepts", async () => {
  const target = {
    id: "target",
    header: "Target",
    question: "Where should this go after these steps?\n1. Review the diff\n2. Check the tests",
    options: [
      { label: "Staging", description: "Smoke test\n2. Review logs" },
      { label: "Canary\n1. Slow" },
      { label: "Canary 1. Slow" },
      { label: "Production", description: "1. Ship" },
    ],
    isOther: true,
  };
  const note = {
    id: "note",
    header: "Note",
    question: "Which note?",
    options: [{ label: "Routine" }, { label: "Urgent" }],
    isOther: true,
  };
  const single = buildAgentHarnessQuestionPromptPayload({ questionId, questions: [target] });
  const grouped = buildAgentHarnessQuestionPromptPayload({ questionId, questions: [target, note] });
  const numbers = (text: string) =>
    [...markdownToTelegramHtml(text).matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));

  expect(numbers((await renderCard(single))?.text ?? "")).toEqual([1, 2, 1, 2, 3, 4]);
  expect(numbers(single.text)).toEqual([1, 2, 1, 2, 3, 4]);
  expect(numbers(grouped.text)).toEqual([1, 2, 1, 2, 3, 4, 1, 2]);
  expect(markdownToTelegramHtml(grouped.text)).toContain(
    "\n2. Canary ⏎ 1. Slow\n3. Canary 1. Slow\n4. Production - 1. Ship\n",
  );
  expect(
    buildPendingQuestionAnswers([target, note], "Question 1: 4\nQuestion 2: 2", true).answers,
  ).toEqual({ target: { answers: ["Production"] }, note: { answers: ["Urgent"] } });
});

it("resolves canonical option C when rendered option A repeats across blocks", async () => {
  const scheduler = createTestGatewayScheduler();
  const manager = new QuestionManager(scheduler);
  const handlers = createQuestionHandlers(
    manager,
    createSecretStoreWriteService({ reloadSecrets: async () => ({ warningCount: 0 }) }),
    scheduler,
  );
  const dispatch = async ({ method, params }: QuestionGatewayCall): Promise<unknown> => {
    const result = await callGatewayHandler(handlers, method, params ?? {}, {
      context: { broadcast: () => undefined },
    });
    expect(result.ok, `question Gateway method ${method}`).toBe(true);
    return result.response;
  };
  questionGatewayTransport.dispatch.mockImplementation(dispatch);

  try {
    const question = {
      header: "Destination",
      question: "Where next?",
      options: ["A", "B", "C"].map((label) => ({ label })),
      multiSelect: false,
      isOther: false,
      isSecret: false,
    };
    await dispatch({
      method: "question.request",
      params: {
        id: questionId,
        questions: [{ questionId: "destination", ...question }],
        timeoutMs: 15_000,
      },
    });
    const questionButton = (optionValue: string) => ({
      label: optionValue,
      action: { type: "question" as const, questionId, optionValue },
    });
    const presentation = {
      blocks: [
        { type: "buttons" as const, buttons: [questionButton("C"), questionButton("A")] },
        { type: "buttons" as const, buttons: [questionButton("A"), questionButton("B")] },
      ],
    };
    const payload = buildAgentHarnessQuestionPromptPayload({
      questionId,
      questions: [{ id: "destination", ...question }],
      options: { presentation },
    });
    const rows = await renderButtons(payload);
    const callbackData = expectDefined(
      rows?.[0]?.[0]?.callback_data,
      "canonical option C callback",
    );
    const optionIndex = Number(callbackData.slice(`tgq1:${questionId}:`.length));

    await expect(
      questionGatewayRuntime.resolveOption({ cfg: {}, questionId, optionIndex, senderId: "42" }),
    ).resolves.toEqual({ status: "answered", questionId: "destination", optionValue: "C" });
    expect(manager.get(questionId)).toMatchObject({
      status: "answered",
      answers: { answers: { destination: ["C"] } },
      resolvedBy: "42",
    });
  } finally {
    manager.close();
    await manager.drain();
    await scheduler.stop();
  }
});
