/* @vitest-environment jsdom */

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  createQuestionHarness,
  recordQuestionResolution,
  requestQuestion,
} from "../../app/question-prompt.test-support.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import {
  dispatchPreloadError,
  stubDocumentNavigation,
} from "../../app/stale-chunk-reload.test-support.ts";
import {
  cancelStaleChunkRecovery,
  installStaleChunkReloadListener,
} from "../../app/stale-chunk-reload.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerQuestionPrompt } from "./chat-composer.test-support.ts";
import {
  ChatQuestionSummary as ChatQuestionSummaryLoader,
  loadRecordedQuestions,
} from "./chat-recorded-questions-loader.ts";
import { message, toolResult } from "./chat-thread-fixtures.test-support.ts";
import { buildItems } from "./chat-thread.test-support.ts";
import { resetChatThreadState } from "./chat-thread.ts";
import { coalesceStreamRuns } from "./chat-turn-presentation.ts";
import { StreamGroupParts } from "./components/chat-message-stream-view.tsx";
import { ChatQuestionSummary } from "./components/chat-question-summary.tsx";
import { threadFixture } from "./components/chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import { render } from "./test-helpers/chat-transcript-native.tsx";

function prompt(status: QuestionPrompt["status"]): QuestionPrompt {
  return {
    ...createComposerQuestionPrompt("question-1", "Which format?"),
    sessionKey: "agent:main:main",
    runId: "run-question",
    expiresAtMs: 60_000,
    status,
  };
}

function items(question: QuestionPrompt, runActive: boolean, messages: unknown[] = []) {
  return buildItems({
    paneId: `pane-${question.status}`,
    sessionKey: "agent:main:main",
    messages,
    runWorking: runActive,
    questionPrompts: [question],
  });
}

afterEach(() => resetChatThreadState());

const questions = createQuestionHarness();

it.each([
  ["answered", "plain-text"],
  ["cancelled", "chat-composer-replacement"],
] as const)("shows the typed reply without a %s question summary", (status, resolvedBy) => {
  const state = questions.createState();
  requestQuestion(state);
  recordQuestionResolution(state, {
    id: "question-1",
    status,
    resolvedBy,
    ...(status === "answered" ? { answers: { answers: { format: ["orchid-lark-4821"] } } } : {}),
  });
  const result = items(state.snapshot[0]!, false, [message("user", "orchid-lark-4821", 2_000)]);
  expect(result.some((item) => item.kind === "question")).toBe(false);
  expect(result.filter((item) => item.kind === "group").map((item) => item.role)).toEqual(["user"]);
});

it("keeps a pending question out of the message stream", () => {
  const result = coalesceStreamRuns(items(prompt("pending"), true));
  const run = result.find((item) => item.kind === "stream-run");

  expect(run).toMatchObject({ kind: "stream-run", parts: [{ kind: "reading-indicator" }] });
});

it("keeps a terminal question between the surrounding transcript turns", () => {
  const result = items(prompt("answered"), false, [
    message("user", "First prompt", 900, { __openclaw: { idempotencyKey: "run-question:user" } }),
    message("assistant", "First reply", 1_300),
    message("user", "Next prompt", 2_000),
  ]);

  expect(result.map((item) => (item.kind === "group" ? item.role : item.kind))).toEqual([
    "user",
    "question",
    "assistant",
    "user",
  ]);
});

const answeredText =
  'Choice: Yes\n\n{"status":"answered","answers":{"answers":{"choice":["Yes"]}}}';
const skippedText =
  'The question was cancelled; proceed with best judgment.\n\n{"status":"no_answer"}';
const expiredText = 'No answer arrived; proceed with best judgment.\n\n{"status":"no_answer"}';
const replacedText =
  'The user sent a new message instead. Follow the new message.\n\n{"status":"no_answer"}';
const run = { __openclaw: { runId: "run-question" } };

const ask = (id: string, header: string, question: string, ...labels: string[]) => ({
  id,
  header,
  question,
  options: labels.map((label) => ({ label })),
});
const formatQuestion = ask("choice", "Choice", "Which format?", "Yes", "No");
const budgetQuestion = ask("budget", "Budget", "What budget?", "500", "900");

function askedAndFinished(
  result: string,
  between: (ReturnType<typeof message> | null)[] = [],
  asked = [formatQuestion],
  callId = "call-1",
  finishedAt = 1_200,
) {
  const call = { type: "toolCall", id: callId, name: "ask_user", arguments: { questions: asked } };
  return [
    message("assistant", [call], 950, run),
    ...between,
    toolResult(callId, "ask_user", [{ type: "text", text: result }], finishedAt, run),
  ];
}

function savedQuestion(...asked: Parameters<typeof askedAndFinished>) {
  return [
    message("user", "First prompt", 900),
    ...askedAndFinished(...asked),
    message("assistant", "First reply", 1_300, run),
    message("user", "Next prompt", 2_000),
  ];
}

function savedItems(messages: unknown[], questionPrompts: QuestionPrompt[] = []) {
  return buildItems({ messages, questionPrompts, sessionKey: "agent:main:main" }).filter(
    (item) => item.kind === "question",
  );
}

it.each([
  ["answered", answeredText, "Yes"],
  ["skipped", skippedText, "Skipped"],
  ["expired", expiredText, "Expired"],
])("shows a question that was %s from saved history in its place", (_outcome, result, shown) => {
  const saved = buildItems({ messages: savedQuestion(result) });

  expect(saved.map((item) => (item.kind === "group" ? item.role : item.kind))).toEqual([
    "user",
    "tool",
    "question",
    "assistant",
    "user",
  ]);
  const question = saved.find((item) => item.kind === "question");
  const container = document.createElement("div");
  mountSolid(
    StreamGroupParts,
    { parts: [question!], options: {}, presentation: "standalone" },
    container,
  );
  return expect
    .poll(() => container.textContent?.replace(/\s+/g, " "))
    .toContain(`Which format? Choice: ${shown}`);
});

it.each([
  ["a typed reply", savedQuestion(answeredText, [message("user", "Yes", 1_100)])],
  ["a replacement message", savedQuestion(replacedText)],
  ["a shortened result", savedQuestion(answeredText.slice(0, -5))],
  ["another field's answer", savedQuestion(answeredText.replace('"choice"', '"budget"'))],
])("adds no saved question card for %s", (_case, messages) => {
  expect(savedItems(messages)).toHaveLength(0);
});

it.each([
  ["expires", "1", expiredText, [formatQuestion], { status: "expired" }],
  [
    "is answered in the panel instead",
    "No",
    answeredText,
    [formatQuestion],
    { answers: { answers: { choice: ["Yes"] } } },
  ],
  [
    "with several parts is answered in the panel",
    "1",
    'Choice: Yes\nBudget: 500\n\n{"status":"answered","answers":{"answers":{"choice":["Yes"],"budget":["500"]}}}',
    [formatQuestion, budgetQuestion],
    { answers: { answers: { choice: ["Yes"], budget: ["500"] } } },
  ],
])("keeps the card when a question %s after a typed reply", (_case, reply, result, asked, kept) => {
  const saved = savedItems(savedQuestion(result, [null, message("user", reply, 1_100)], asked));

  expect(saved[0]).toMatchObject({ recorded: kept });
});

it("keeps the header the live card showed", () => {
  const saved = savedItems(
    savedQuestion(answeredText, [], [{ ...formatQuestion, header: "  Backup plan" }]),
  );

  expect(saved[0]).toMatchObject({
    recorded: { questions: [{ header: "Backup plan" }] },
  });
});

it.each([
  ["Which format?", 1],
  ["Choice: Yes", 1],
  ["Next month", 0],
])("finds a saved question by searching for %s", (searchQuery, count) => {
  const found = buildItems({
    sessionKey: "agent:main:main",
    messages: savedQuestion(answeredText),
    searchOpen: true,
    searchQuery,
  });

  expect(found.filter((item) => item.kind === "question")).toHaveLength(count);
});

it.each(["pending", "answered"] as const)(
  "keeps the first of two identical questions while the second is %s",
  (status) => {
    const live = { ...prompt(status), createdAtMs: 1_300 };
    const shown = savedItems(
      [
        ...askedAndFinished(answeredText),
        ...(status === "pending"
          ? []
          : askedAndFinished(answeredText, [], [formatQuestion], "call-2", 1_400)),
      ],
      [live],
    ).map((item) => item.questionId);

    expect(shown).toEqual(["run-question:call-1", ...(status === "pending" ? [] : [live.id])]);
  },
);

it("shows a question once while the page still holds the live card", () => {
  const live = prompt("answered");
  expect(savedItems(savedQuestion(answeredText), [live])).toMatchObject([{ questionId: live.id }]);
});

it.each([prompt("unavailable"), { ...prompt("expired"), locallyExpired: true }])(
  "shows the saved answer instead of a local $status outcome",
  (live) => {
    const shown = savedItems(savedQuestion(answeredText), [live]);
    expect(shown).toMatchObject([
      { recorded: { status: "answered", answers: { answers: { choice: ["Yes"] } } } },
    ]);
  },
);

it("refreshes the outcome when the same result row changes", () => {
  savedItems(savedQuestion(expiredText));
  expect(savedItems(savedQuestion(answeredText))[0]).toMatchObject({
    recorded: { status: "answered" },
  });
});

it("does not hide an answer for an identical reply steered to another run", () => {
  const reply = message("user", "Yes", 1_100, { __openclaw: { steerTargetRunId: "elsewhere" } });
  expect(savedItems(savedQuestion(answeredText, [reply]))).toHaveLength(1);
});

it.each([
  ["matches a reused call ID within its run", ["run-a", "run-b"], ["Which format?"]],
  ["leaves an ambiguous call in one run unmatched", ["run-a", "run-a"], []],
  ["leaves a reused call ID without runs unmatched", [undefined, undefined], []],
])("%s", (_case, runs, shown) => {
  const [first, second] = runs.map((runId) => ({ __openclaw: { runId } }));
  const [call, result] = askedAndFinished(answeredText);
  const disk = { ...formatQuestion, question: "Which disk?" };
  const [other] = askedAndFinished(answeredText, [], [disk]);
  const saved = savedItems([
    { ...call, ...first },
    { ...other, ...second },
    { ...result, ...first },
  ]);

  expect(saved.map((item) => item.recorded?.questions[0]?.question)).toEqual(shown);
});

it("keeps the page open when question cards are missing after an update", async () => {
  vi.useFakeTimers();
  const replace = stubDocumentNavigation();
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        '<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO={"buildId":"updated"};</script>',
      ),
  );
  const uninstall = installStaleChunkReloadListener();
  const error = new TypeError("Failed to fetch dynamically imported module: card.js");
  const preload = vi.spyOn(ChatQuestionSummaryLoader, "preload").mockImplementation(() => {
    dispatchPreloadError(error);
    return Promise.reject(error);
  });
  onTestFinished(() => {
    uninstall();
    cancelStaleChunkRecovery();
    preload.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  await expect(loadRecordedQuestions()).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).not.toHaveBeenCalled();
});

it("keeps messages readable when the question card fails to load, then adds the card", async () => {
  installTranscriptDomMocks();
  const retry = Promise.withResolvers<void>();
  const load = ChatQuestionSummaryLoader.preload;
  const preload = vi
    .spyOn(ChatQuestionSummaryLoader, "preload")
    .mockRejectedValueOnce(new Error("card unavailable"))
    .mockImplementation(() => retry.promise.then(load));
  const { container, transcript, rerender } = threadFixture(
    threadProps("failed-question", "agent:main:main", savedQuestion(answeredText), {
      restoring: true,
    }),
  );
  onTestFinished(() => {
    render(null, container);
    transcript.dispose();
    resetTranscriptTestDom();
    preload.mockRestore();
  });
  rerender();

  await waitForSolid(() => expect(container.textContent).toContain("First reply"));
  expect(container.querySelector(".chat-question-summary")).toBeNull();

  retry.resolve();
  await waitForSolid(() =>
    expect(container.querySelector(".chat-question-summary")?.textContent).toContain("Yes"),
  );
});

it.each([
  ["answered", "Yes"],
  ["cancelled", "Skipped"],
  ["expired", "Expired"],
  ["unavailable", "Unavailable"],
] as const)("keeps the full question with its %s outcome", (status, outcome) => {
  const question = prompt(status);
  question.answeredElsewhere = true;
  question.answers = { answers: { choice: ["Yes"] } };
  const container = document.createElement("div");

  mountSolid(ChatQuestionSummary, { prompt: question }, container);
  expect(
    container.querySelector(".chat-question-summary")?.textContent?.replace(/\s+/g, " "),
  ).toContain(`Which format? Choice: ${outcome}`);
  expect(container.querySelector(".chat-question-panel")).toBeNull();
});

it.each([false, true])(
  "shows a deliberately blank optional answer (recovered: %s)",
  (recovered) => {
    const question = prompt("answered");
    question.questions[0]!.allowEmpty = true;
    question.answeredElsewhere = recovered;
    question.answers = { answers: { choice: [] } };
    const container = document.createElement("div");

    mountSolid(ChatQuestionSummary, { prompt: question }, container);

    expect(container.textContent?.replace(/\s+/g, " ")).toContain("Choice: Left blank");
    expect(container.textContent).not.toContain("Answered");
  },
);

it("never echoes a secret answer in the terminal transcript summary", () => {
  const answered = prompt("answered");
  answered.questions = [
    {
      questionId: "api_key",
      header: "API key",
      question: "Provide the deployment API key",
      options: [],
      isSecret: true,
      secretStore: { name: "FAKE_DEPLOYMENT_API_KEY", kind: "secret" },
    },
  ];
  answered.answeredElsewhere = true;
  answered.answers = { answers: { api_key: ["fake-secret-never-render"] } };
  const container = document.createElement("div");

  mountSolid(ChatQuestionSummary, { prompt: answered }, container);

  expect(container.textContent?.replace(/\s+/g, " ")).toContain("API key: Answered");
  expect(container.textContent).toContain("Provide the deployment API key");
  expect(container.textContent).not.toContain("fake-secret-never-render");
  expect(container.innerHTML).not.toContain("fake-secret-never-render");
});
