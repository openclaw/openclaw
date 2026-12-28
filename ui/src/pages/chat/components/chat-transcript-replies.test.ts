/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { createState } from "../chat-gateway.test-support.ts";
import { handleChatGatewayEvent } from "../chat-gateway.ts";
import { syncSelectedSessionMessageSubscription } from "../chat-history-subscription.ts";
import { requestCalls } from "../chat-host.test-support.ts";
import { createChatPaneResourceProps } from "../chat-pane-resource-presentation.ts";
import { makeChatPageHost } from "../chat-pending-inputs.test-support.ts";
import { nativeMessage, openAIModel, person } from "../chat-thread-fixtures.test-support.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import {
  createTestTranscript as createTranscript,
  stubAnimationFrames,
} from "../chat-view.test-helpers.ts";
import { projectChatTranscriptMetadata } from "../session-message-cache.ts";
import { loadNoticeContent } from "../system-notice-kinds.ts";
import {
  render,
  renderChatThread,
  renderTranscriptSearch,
} from "../test-helpers/chat-transcript-native.tsx";
import {
  getTranscriptState,
  toggleTranscriptSearch,
  type ChatThreadProps,
} from "./chat-thread-interactions.ts";
import {
  emitTranscriptResize,
  transcriptContainer,
} from "./chat-transcript-fixture.test-support.tsx";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  requireElement,
  threadProps,
} from "./chat-transcript.test-support.ts";

await loadNoticeContent.preload();

const transcripts: ReturnType<typeof createTranscript>[] = [];
function createTestTranscript(...args: Parameters<typeof createTranscript>) {
  const transcript = createTranscript(...args);
  transcripts.push(transcript);
  return transcript;
}
function threadView(props: ChatThreadProps, transcript = createTestTranscript()) {
  const container = transcriptContainer();
  const rerender = (start = false) => {
    render(renderChatThread(props, transcript), container);
    if (start) {
      transcript.start();
    }
    transcript.update();
  };
  const start = async () => {
    rerender();
    transcript.start();
    await flushDeferredRowPrune();
  };
  return { transcript, container, rerender, start };
}
const inlineReply = ".chat-reply-attribution--inline button";
const replyName = ".chat-reply-attribution__name";
const replyTarget = "chat-bubble--reply-target";
function expectEntryText(container: HTMLElement, id: string, text: string) {
  expect(requireElement(container, `[data-entry-id="${id}"]`).textContent).toContain(text);
}
function replyAccess(
  read: () => unknown = () => undefined,
): NonNullable<ChatThreadProps["replyMessageAccess"]> {
  return { revision: 0, navigationId: null, read, open: vi.fn() };
}
function replyProps(messages: ChatThreadProps["messages"], changes: Partial<ChatThreadProps> = {}) {
  return threadProps("replies", "agent:main:main", messages, changes);
}

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  for (const transcript of transcripts.splice(0)) {
    transcript.dispose();
  }
  vi.useRealTimers();
  resetTranscriptTestDom();
});

it("requests live output when reply navigation reveals an auto-expanded running card", async () => {
  const sessionKey = "agent:main:dashboard:reply-tool";
  const runId = "run-reply";
  const host = makeChatPageHost({
    sessionKey,
    chatVerboseLevel: "full",
    requestHandlers: {
      "sessions.messages.subscribe": { key: sessionKey },
    },
  });
  host.settings = { ...host.settings, chatInlineCommands: false };
  await syncSelectedSessionMessageSubscription(host);
  const fullRequests = () =>
    requestCalls(host.request, "sessions.messages.subscribe").filter(
      ([, params]) => (params as { includeLiveToolOutput?: boolean }).includeLiveToolOutput,
    );
  const source = {
    role: "assistant",
    runId,
    toolCallId: "recent",
    timestamp: 1000,
    __openclawToolStreamLive: true,
    __openclaw: { id: "original", runId },
    content: [
      { type: "toolcall", id: "recent", name: "exec", arguments: { command: "printf report" } },
    ],
  };
  const followUp = turn("followup", "user", "Follow up", { replyToId: "original" }, 2000);
  const access = replyAccess(() => source);
  const props = threadProps("reply-tool", sessionKey, [source, followUp], {
    ...createChatPaneResourceProps()(host, createInitializationContext()),
    runId,
    runActive: true,
    showToolCalls: true,
    replyMessageAccess: access,
  });
  const { container, transcript, start, rerender } = threadView(
    props,
    createTestTranscript(props.paneId),
  );
  await start();
  await vi.dynamicImportSettled();
  await expect
    .poll(() => container.querySelector(".chat-tool-row")?.getAttribute("aria-expanded"), {
      message: "initial automatic disclosure",
    })
    .toBe("true");
  await expect.poll(() => fullRequests().length).toBe(1);
  const search = getTranscriptState(props.paneId).search;
  search.toggle();
  search.setQuery(compileTranscriptSearch("Follow up"));
  rerender();
  await waitForSolid(() => expect(container.querySelector(".chat-tool-row")).toBeNull());
  await expect
    .poll(() => host.chatSessionMessageSubscription?.includeLiveToolOutput === true)
    .toBe(false);
  const beforeReveal = fullRequests().length;
  requireElement(container, inlineReply).click();
  expect(access.open).toHaveBeenCalledWith("original");
  props.replyMessageAccess = { ...access, revision: 1, navigationId: "original" };
  props.messages = [source, followUp];
  render(renderChatThread({ ...props }, transcript), container);
  await vi.dynamicImportSettled();
  expect(transcript.revealMessage("original")).toBe(true);
  rerender();
  await flushDeferredRowPrune();
  await expect
    .poll(() => container.querySelector(".chat-tool-row")?.getAttribute("aria-expanded"), {
      message: "reply target disclosure",
    })
    .toBe("true");
  await expect.poll(() => fullRequests().length).toBe(beforeReveal + 1);
  render(null, container);
});

function replyMessages() {
  return [
    turn("source", "assistant", "The original answer", {}, 1_000),
    turn("followup", "user", "Follow up", { replyToId: "source" }, 2_000),
  ] as const;
}

it.each([
  { name: "ordinary motion", reducedMotion: false, textless: false },
  { name: "reduced motion", reducedMotion: true, textless: false },
  { name: "textless original", reducedMotion: false, textless: true },
])(
  "reveals read-only loaded replies and owns their flash lifetime: $name",
  async ({ reducedMotion, textless }) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion") && reducedMotion,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const [source, reply] = replyMessages();
    const props = replyProps([
      textless
        ? {
            ...source,
            role: "user",
            content: [],
            __openclaw: { ...source["__openclaw"], replyToId: "elsewhere" },
          }
        : source,
      reply,
    ]);
    const { transcript, container, rerender } = threadView(props);
    rerender(true);
    await waitForSolid(() => expect(transcript.isPositionSettled).toBe(true));

    const preview = await waitForSolid(() =>
      expectDefined(container.querySelector<HTMLButtonElement>(inlineReply), "reply preview"),
    );
    if (!textless) {
      expect(preview?.getAttribute("aria-label")).toBe("Replying to Molty");
    }
    expect(preview?.textContent).not.toContain("source");

    const sourceBubble = requireElement(container, ".chat-bubble[data-entry-id='source']");
    const flushFrames = stubAnimationFrames();
    const clickReply = async () => {
      preview?.click();
      await Promise.resolve();
      flush();
      await Promise.resolve();
      flushFrames();
      flush();
      await Promise.resolve();
    };
    const duration = reducedMotion ? 1_000 : 1_200;
    vi.useFakeTimers({ toNotFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    await clickReply();
    expect(sourceBubble.classList.contains(replyTarget)).toBe(true);
    if (!textless) {
      sourceBubble.firstElementChild!.dispatchEvent(new Event("animationend", { bubbles: true }));
    }
    expect(sourceBubble.classList.contains(replyTarget)).toBe(true);
    vi.advanceTimersByTime(duration / 2);
    await clickReply();
    vi.advanceTimersByTime(duration - 1);
    expect(sourceBubble.classList.contains(replyTarget)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(sourceBubble.classList.contains(replyTarget)).toBe(false);
    await clickReply();
    transcript.dispose();
    expect(sourceBubble.classList.contains(replyTarget)).toBe(false);
  },
);

it("hydrates an unloaded reply preview without inserting its source row", async () => {
  const [sourceMessage, followUp] = replyMessages();
  let resolvedMessage: unknown = undefined;
  const access = replyAccess(() => resolvedMessage);
  const props = replyProps([followUp], {
    userId: "profile-viewer",
    userName: "Unrelated Viewer",
    replyMessageAccess: access,
  });
  const { container, rerender, start } = threadView(props);
  await start();

  expect(container.querySelector("[data-entry-id='source']")).toBeNull();

  resolvedMessage = { ...sourceMessage, content: "The original message" };
  access.revision += 1;
  rerender();

  const preview = container.querySelector<HTMLButtonElement>(inlineReply);
  expect(preview?.querySelector(replyName)?.textContent?.trim()).toBe("Molty");
  expect(container.querySelector("[data-entry-id='source']")).toBeNull();
  preview?.click();
  expect(access.open).toHaveBeenCalledWith("source");
});

it.each([false, true])(
  "opens folded work when a reply navigation loads its source (run frame: %s)",
  async (framed) => {
    const [sourceMessage, followUp] = replyMessages();
    const props = replyProps([followUp], { sessionKey: "agent:main:dashboard:reply" });
    const access = replyAccess(() => sourceMessage);
    props.replyMessageAccess = access;
    const { transcript, container, rerender, start } = threadView(
      props,
      createTestTranscript(props.paneId),
    );
    await start();
    const viewport = requireElement(container, ".chat-thread");
    viewport.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      viewport.scrollTop = typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
      viewport.dispatchEvent(new Event("scroll"));
    };
    requireElement(container, inlineReply).click();
    expect(access.open).toHaveBeenCalledWith("source");
    props.replyMessageAccess.navigationId = "source";
    props.messages = [
      {
        role: "user",
        content: "Prepare an answer",
        timestamp: 0,
        ...(framed ? { __openclaw: { idempotencyKey: "source-run:user" } } : {}),
      },
      {
        ...sourceMessage,
        ...openAIModel,
        phase: "commentary",
        ...(framed ? { runId: "source-run" } : {}),
      },
      {
        role: "assistant",
        ...openAIModel,
        phase: "final_answer",
        content: "Final answer",
        timestamp: 1_500,
        ...(framed ? { runId: "source-run" } : {}),
      },
      followUp,
    ];
    rerender();
    expect(transcript.revealMessage("source")).toBe(true);
    rerender();
    await flushDeferredRowPrune();
    expect(requireElement(container, ".chat-work-group button").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(requireElement(container, "[data-entry-id='source']").textContent).toContain(
      "The original answer",
    );
  },
);

it.each([true, false])(
  "keeps answers and independent automation deliveries visible (foreground run identity: %s)",
  async (keyed) => {
    const runId = "approval-question-run";
    const run = keyed ? { runId } : {};
    const prompt = keyed ? { idempotencyKey: `${runId}:user` } : {};
    const props = threadProps("pane-automation-replies", "agent:main:dashboard:approval", [
      turn("question", "user", "How was that approved?", prompt, 1_000),
      {
        ...turn("commentary", "assistant", "Checking the saved approval.", run, 2_000),
        ...openAIModel,
        phase: "commentary",
      },
      {
        ...turn("answer", "assistant", "An operator approved it.", run, 3_000),
        ...openAIModel,
        stopReason: "stop",
      },
    ]);
    const { container, rerender, start } = threadView(props);
    await start();
    expectEntryText(container, "answer", "An operator approved it.");
    expect(container.querySelector('[data-entry-id="commentary"]')).toBeNull();
    props.messages = [
      ...props.messages,
      {
        role: "assistant",
        api: "openclaw-transcript",
        provider: "openclaw",
        model: "automation-result",
        stopReason: "stop",
        content: "New application error.",
        timestamp: 4_000,
        openclawAutomation: { kind: "cron", jobId: "saved-watcher", runId: "cron-1" },
        __openclaw: { id: "alert" },
      },
    ];
    rerender();
    await flushDeferredRowPrune();
    expectEntryText(container, "answer", "An operator approved it.");
    expectEntryText(container, "alert", "New application error.");
    expect(container.querySelector('[data-entry-id="commentary"]')).toBeNull();
    props.runId = "next-foreground-run";
    props.runActive = true;
    props.runWorking = true;
    props.streamStartedAt = 6_000;
    rerender();
    await flushDeferredRowPrune();
    const alert = requireElement(container, '[data-entry-id="alert"]');
    const progress = requireElement(container, ".chat-working-indicator");
    expect(alert.closest(".chat-group")?.contains(progress)).toBe(false);
    expect(alert.closest(".chat-agent-run-frame")?.contains(progress) ?? false).toBe(false);
  },
);

const alice = person("alice", "Alice");
const bob = person("bob", "Bob");
const owner: NonNullable<GatewaySessionRow["owner"]> = {
  actor: { type: "human", id: "alice", identity: { type: "profile", id: "alice" } },
};
const turn = (
  id: string,
  role: string,
  content: string,
  openclaw: object = {},
  timestamp = Number(id.replace(/\D/g, "")),
) => nativeMessage(role, content, timestamp, { id, ...openclaw });
const ownPromptReply = [
  turn("p1", "user", "Deploy?", alice),
  turn("a2", "assistant", "Deploying", { replyToId: "p1" }),
];
const keyedPrompt = (run = "run-a") =>
  turn("p2", "user", "hey hey", { ...alice, idempotencyKey: run + ":user" });
const prompt = keyedPrompt();
const unrelated = turn("p3", "user", "Unrelated", bob);
const answer = (metadata: object = {}) => ({
  ...turn("a4", "assistant", "Tô aqui", metadata),
  openclawDelivery: { replyToCurrent: true },
});
const linkedAnswer = answer({ runId: "run-a" });
const olderPrompt = turn("p3", "user", "Unrelated", alice);
const duplicatePrompt = turn("p1", "user", "Earlier", { ...alice, idempotencyKey: "run-a:user" });
const mirroredAnswer = answer({ mirrorOrigin: "discord", idempotencyKey: "run-a" });
const systemReply = [
  turn("p1", "user", "Report?", { ...alice, idempotencyKey: "run-a:user" }),
  {
    ...turn("p2", "user", "[System] Scheduled report", { idempotencyKey: "run-b:user" }),
    provenance: { kind: "internal_system", sourceTool: "cron" },
  },
  { ...turn("a3", "assistant", "Report", { replyToId: "p1" }), runId: "run-b" },
];
const deliveredSend = (automation?: object) => ({
  role: "assistant",
  api: "openclaw-transcript",
  provider: "openclaw",
  model: "automation-result",
  stopReason: "stop",
  content: "Has the payment been recorded?",
  timestamp: 4,
  __openclaw: { id: "a4", idempotencyKey: "outbound-delivery:delivery-1:0" },
  ...(automation ? { openclawAutomation: automation } : {}),
});

it("shows a background wake without a reply header while streaming and after persistence", async () => {
  const messages = [
    turn("p1", "user", "Earlier", bob),
    turn("p2", "user", "Status?", alice),
    turn("a3", "assistant", "Ready"),
  ];
  const runId = "wake";
  const historyState = createState({
    sessionKey: "agent:main:main",
    chatRunId: runId,
    chatMessages: messages,
  });
  handleChatGatewayEvent(historyState, {
    runId,
    sessionKey: historyState.sessionKey,
    state: "delta",
    seq: 1,
    message: turn("a4", "assistant", "Scheduled check", { turnBoundary: true }),
  });
  const props = replyProps(messages, {
    historyState,
    runId,
    stream: historyState.chatStream,
    streamStartedAt: 3,
  });
  const { container, start, rerender } = threadView(props);
  await start();
  expect(container.textContent).toContain("Scheduled check");
  expect(container.textContent).not.toContain("Replying to");
  props.stream = null;
  props.runId = null;
  props.messages = [
    ...messages,
    turn("a4", "assistant", "Check finished", { runId, turnBoundary: true }),
  ];
  rerender();
  await flushDeferredRowPrune();
  expectEntryText(container, "a4", "Check finished");
  expect(container.textContent).not.toContain("Replying to");
});

it("links a tool handoff to the original prompt without a Resumed divider", async () => {
  const runId = "followup";
  const messages = [
    prompt,
    turn("p3", "user", "Other question", { ...bob, idempotencyKey: "run-b:user" }),
  ];
  const historyState = createState({
    sessionKey: "agent:main:main",
    chatRunId: runId,
    chatMessages: messages,
  });
  const link = { handoffSourceRunId: "run-a" };
  handleChatGatewayEvent(historyState, {
    runId,
    sessionKey: historyState.sessionKey,
    state: "delta",
    seq: 1,
    message: turn("a4", "assistant", "Finishing", link),
  });
  handleChatGatewayEvent(historyState, {
    runId,
    sessionKey: historyState.sessionKey,
    state: "delta",
    seq: 2,
    deltaText: " now",
  });
  const props = replyProps(messages, {
    historyState,
    runId,
    stream: historyState.chatStream,
    streamStartedAt: 4,
  });
  const { container, start, rerender } = threadView(props);
  await start();
  expect(container.textContent).toContain("Finishing");
  expect.soft(container.querySelector(replyName)?.textContent).toBe("Alice");
  expect(container.textContent).not.toContain("Resumed");
  props.stream = null;
  props.runId = null;
  props.messages = [...messages, turn("a5", "assistant", "Finished", { runId, ...link })];
  rerender();
  await flushDeferredRowPrune();
  expectEntryText(container, "a5", "Finished");
  expect(container.querySelector(replyName)?.textContent).toBe("Alice");
  expect(container.textContent).not.toContain("Resumed");
});

it("keeps a direct answer unlabeled across a tool result and an unkeyed final section", async () => {
  const { container, start } = threadView(
    replyProps([
      turn("p1", "user", "Earlier", bob),
      prompt,
      turn("a3", "assistant", "Checking", { runId: "run-a" }),
      { ...turn("t4", "toolResult", "Passed"), toolName: "exec", toolCallId: "check" },
      turn("a5", "assistant", "Ready"),
    ]),
  );
  await start();
  expectEntryText(container, "a3", "Checking");
  expectEntryText(container, "a5", "Ready");
  expect(container.querySelector(replyName)).toBeNull();
});

it("keeps one reply header when a context handoff is recorded after commentary starts", async () => {
  const run = { runId: "run-a" };
  const messages = [
    prompt,
    unrelated,
    { ...turn("a3", "assistant", "Checking the layout", run), ...openAIModel, phase: "commentary" },
    {
      ...turn("a4", "assistant", "", {
        ...run,
        contextHandoff: { previousModel: "fixture/old", omitted: 12 },
      }),
      ...openAIModel,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "check", name: "exec", arguments: { command: "pwd" } }],
    },
    {
      ...turn("a5", "assistant", "Checking the controls", run),
      ...openAIModel,
      phase: "commentary",
    },
  ];
  const props = threadProps("handoff", "agent:main:dashboard:handoff", messages, {
    showToolCalls: true,
  });
  const { container, start, rerender } = threadView(props);
  await start();
  expect(container.textContent).toContain("Context handoff");
  expectEntryText(container, "a3", "Checking the layout");
  expectEntryText(container, "a5", "Checking the controls");
  const names = () =>
    [...container.querySelectorAll(replyName)].map((el) => el.textContent?.trim());
  expect(names()).toEqual(["Alice"]);

  props.messages = [
    ...messages,
    { ...turn("a6", "assistant", "All checks passed", run), ...openAIModel, stopReason: "stop" },
  ];
  rerender();
  await flushDeferredRowPrune();
  expectEntryText(container, "a6", "All checks passed");
  expect(requireElement(container, ".chat-work-group button").getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(names()).toEqual(["Alice"]);
});

type ContextSession = Pick<GatewaySessionRow, "owner" | "participants">;
type ReplyContext = [string, ChatThreadProps["messages"], string[], ContextSession?];
const outsideParticipant: ContextSession = {
  owner,
  participants: [{ identity: { type: "profile", id: "bob" }, label: "Bob" }],
};
const ownerParticipant: ContextSession = {
  owner,
  participants: [{ identity: { id: "alice", type: "profile" }, label: "Alice" }],
};
it.each<ReplyContext>([
  [
    "direct answer in a shared chat",
    [prompt, turn("a4", "assistant", "Ready")],
    [],
    outsideParticipant,
  ],
  [
    "an intervening question",
    [prompt, unrelated, turn("a4", "assistant", "Ready", { runId: "run-a" })],
    ["Alice"],
  ],
  [
    "an earlier question is identified only by its client and run",
    [
      turn("p1", "user", "Earlier", alice),
      turn("p2", "user", "Check status", {
        idempotencyKey: "run-a:user",
        transport: { clients: [{ id: "cli", mode: "cli", displayName: "Task helper" }] },
      }),
      unrelated,
      turn("a4", "assistant", "Ready", { runId: "run-a" }),
    ],
    ["via CLI (Task helper)"],
  ],
  [
    "an accepted steer immediately precedes the answer",
    [
      prompt,
      turn("p3", "user", "Also check permissions", {
        ...bob,
        idempotencyKey: "steer:user",
        steerTargetRunId: "run-a",
      }),
      turn("a4", "assistant", "Ready", { runId: "run-a" }),
    ],
    [],
  ],
  [
    "a background task resumes without a matching prompt",
    [
      turn("p1", "user", "Earlier", alice),
      unrelated,
      turn("a4", "assistant", "Finished", { runId: "another", continuation: { source: "exec" } }),
    ],
    ["Bob"],
  ],
  ["owned run", [prompt, unrelated, linkedAnswer], ["Alice"]],
  ["1:1 current prompt", [prompt, linkedAnswer], []],
  ["1:1 older prompt", [prompt, olderPrompt, linkedAnswer], ["Alice"]],
  ["legacy reply", [prompt, unrelated, answer()], []],
  ["unkeyed prompt", [turn("p2", "user", "hey hey", alice), unrelated, linkedAnswer], []],
  ["another run", [keyedPrompt("run-b"), unrelated, linkedAnswer], []],
  ["ambiguous owners", [duplicatePrompt, prompt, unrelated, linkedAnswer], []],
  ["channel mirror", [prompt, unrelated, mirroredAnswer], []],
  ["system turn answers older human", systemReply, ["Alice"]],
  [
    "a wake explicitly quotes a human",
    [
      prompt,
      unrelated,
      turn("a4", "assistant", "Done", { runId: "wake", turnBoundary: true, replyToId: "p2" }),
    ],
    ["Alice"],
  ],
  [
    "send from another conversation",
    [prompt, unrelated, deliveredSend({ kind: "session", sessionKey: "agent:main:other" })],
    [],
  ],
  ["send with no producing conversation", [prompt, unrelated, deliveredSend()], []],
  [
    "a delivery interrupts a foreground run",
    [
      turn("p1", "user", "Earlier", bob),
      prompt,
      deliveredSend({ kind: "session", sessionKey: "agent:main:other" }),
      turn("a5", "assistant", "Foreground answer", { runId: "run-a" }),
    ],
    ["Alice"],
  ],
  [
    "a delivery interrupts two sections of the same answer",
    [
      turn("p1", "user", "Earlier", bob),
      prompt,
      turn("a3", "assistant", "Checking", { runId: "run-a" }),
      deliveredSend({ kind: "session", sessionKey: "agent:main:other" }),
      turn("a5", "assistant", "Ready", { runId: "run-a" }),
    ],
    ["Alice"],
  ],
  ["off-page participant", ownPromptReply, ["Alice"], outsideParticipant],
  ["reordered owner identity", ownPromptReply, [], ownerParticipant],
])(
  "keeps cached reply attribution from the full conversation when %s",
  async (_name, messages, strips, session) => {
    vi.stubGlobal("scheduler", { yield: () => Promise.resolve() });
    const props = replyProps([...messages]);
    if (session) {
      props.transcriptMetadata = projectChatTranscriptMetadata({
        key: props.sessionKey,
        kind: "direct",
        updatedAt: 1,
        ...session,
      } as GatewaySessionRow);
    }
    const { transcript, container, rerender } = threadView(props);
    rerender(true);
    await waitForSolid(() => expect(transcript.isPositionSettled).toBe(true));
    const names = [...container.querySelectorAll(".chat-reply-attribution--reply")].map((strip) =>
      strip.querySelector(replyName)?.textContent?.trim(),
    );
    expect(container.textContent?.split("Replying to").length).toBe(names.length + 1);
    expect(names).toEqual(strips);
  },
);

it.each([
  { target: "loaded explicit", loaded: true, readOnly: false },
  { target: "unloaded explicit", loaded: false, readOnly: false },
  { target: "loaded automatic in a read-only archive", loaded: true, readOnly: true },
])("clears search and navigates to a $target reply target", async ({ loaded, readOnly }) => {
  const transcript = createTestTranscript();
  const searchContainer = transcriptContainer();
  const threadContainer = transcriptContainer();
  const access = replyAccess();
  const [sourceMessage, followUp] = replyMessages();
  const sourceId = readOnly ? "p2" : "source";
  const sourceSelector = `[data-entry-id='${sourceId}']`;
  const props = replyProps(
    readOnly
      ? [
          turn("p1", "user", "Original for Alice", alice),
          turn("p2", "user", "Original for Bob", bob),
          turn("a3", "assistant", "Follow up for Bob"),
        ]
      : [
          ...(loaded ? [sourceMessage] : []),
          {
            ...followUp,
            __openclaw: {
              ...followUp["__openclaw"],
              replyToPreview: { text: "The original answer", senderLabel: "Molty" },
            },
          },
        ],
  );
  if (readOnly) {
    props.selectedSession = {
      key: props.sessionKey,
      kind: "direct",
      updatedAt: 1,
      archived: true,
    };
  } else {
    props.replyMessageAccess = access;
  }
  const rerender = () => {
    render(renderTranscriptSearch(props.paneId), searchContainer);
    render(renderChatThread(props, transcript), threadContainer);
    transcript.update();
  };
  toggleTranscriptSearch(props.paneId);
  rerender();
  transcript.start();
  await vi.dynamicImportSettled();
  const input = await waitForSolid(
    () => requireElement(searchContainer, "input") as HTMLInputElement,
  );
  vi.useFakeTimers();
  input.value = "Follow up";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);

  expect(threadContainer.querySelector(sourceSelector)).toBeNull();
  requireElement(threadContainer, ".chat-reply-attribution button").click();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  await Promise.resolve();
  vi.advanceTimersToNextFrame();
  flush();
  await Promise.resolve();

  expect(searchContainer.querySelector("input")).toBeNull();
  if (readOnly) {
    expect(access.open).not.toHaveBeenCalled();
    const target = requireElement(threadContainer, sourceSelector);
    emitTranscriptResize(expectDefined(target.closest(".chat-virtual-row"), "reply row"), 800, 100);
    await waitForSolid(() => expect(target.classList.contains(replyTarget)).toBe(true));
  } else {
    expect(access.open).toHaveBeenCalledWith(sourceId);
  }
});

it.each(["group", "frame"] as const)(
  "refreshes an unchanged reply %s when its older original loads or changes",
  async (presentation) => {
    vi.spyOn(Date, "now").mockReturnValue(60_000);
    const history = [
      turn("p1000", "user", "Alice", { senderId: "alice", senderName: "Alice" }),
      turn("p3000", "user", "Bob", {
        senderId: "bob",
        senderName: "Bob",
        idempotencyKey: "reply-run:user",
      }),
      {
        ...turn("a4000", "assistant", "Answer", {
          replyToId: "p500",
          replyToPreview: { senderLabel: "Old label", text: "Old snapshot" },
        }),
        phase: "final_answer",
        stopReason: "stop",
        ...(presentation === "frame" ? { runId: "reply-run" } : {}),
      },
    ];
    const props = replyProps(history, { sessionKey: "agent:main:dashboard:reply-source" });
    const { container, rerender, start } = threadView(props);
    const attribution = () =>
      expectDefined(
        container
          .querySelector('[data-entry-id="a4000"]')
          ?.closest(".chat-group")
          ?.querySelector(".chat-reply-attribution--reply"),
        "reply attribution",
      );
    await start();
    expect(attribution().querySelector(`button ${replyName}`)?.textContent).toBe("Old label");

    for (const [name, text] of [
      ["Carol", "Original question loaded"],
      ["Caroline", "Original question corrected"],
    ] as const) {
      props.messages = [
        turn("p500", "user", text, { senderId: "carol", senderName: name }),
        ...history,
      ];
      rerender();
      await flushDeferredRowPrune();
      expect(attribution().querySelector(`button ${replyName}`)?.textContent).toBe(name);
    }
  },
);
