/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { syncSelectedSessionMessageSubscription } from "../chat-history-subscription.ts";
import { requestCalls } from "../chat-host.test-support.ts";
import { createChatPaneResourceProps } from "../chat-pane-resource-presentation.ts";
import { makeChatPageHost } from "../chat-pending-inputs.test-support.ts";
import { admitChatHistoryPages } from "../chat-pane-history-packets.runtime.ts";
import { createRefreshChatPane } from "../chat-pane-history.test-support.ts";
import * as transcriptResidency from "../chat-pane-transcript-residency.ts";
import { openAIModel } from "../chat-thread-fixtures.test-support.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import {
  createTestTranscript as createTranscript,
  stubAnimationFrames,
} from "../chat-view.test-helpers.ts";
import { projectChatTranscriptMetadata } from "../session-message-cache.ts";
import {
  render,
  renderChatThread,
  renderTranscriptSearch,
} from "../test-helpers/chat-transcript-native.tsx";
import * as chatMessage from "./chat-message-group-frame.ts";
import { getTranscriptState, toggleTranscriptSearch, type ChatThreadProps } from "./chat-thread-interactions.ts";
import { emitTranscriptResize, transcriptContainer } from "./chat-transcript-fixture.test-support.tsx";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  requireElement,
  threadProps,
} from "./chat-transcript.test-support.ts";

const transcripts: ReturnType<typeof createTranscript>[] = [];
function createTestTranscript(...args: Parameters<typeof createTranscript>) {
  const transcript = createTranscript(...args);
  transcripts.push(transcript);
  return transcript;
}
function threadView(props: ChatThreadProps, transcript = createTestTranscript()) {
  const container = document.body.appendChild(document.createElement("div"));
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

it.each(["older", "newer"] as const)(
  "keeps mounted survivor frames idle after %s history replaces unchanged reply facts",
  async (direction) => {
    // Keep both replacement windows mounted so frame reuse is independent of window admission.
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(2_000);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 2_000),
    );
    vi.stubGlobal("innerHeight", 2_000);
    const { pane, state } = createRefreshChatPane();
    onTestFinished(() => pane.chatProps?.transcript.dispose());
    const messages = Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `reply-fact body ${index + 1}`,
      timestamp: (index + 1) * 10,
      __openclaw: { id: `reply-fact-${index + 1}`, seq: index + 1, runId: `turn-${index >> 1}` },
    }));
    const initial = direction === "older" ? messages.slice(4) : messages.slice(0, 10);
    const incoming = direction === "older" ? messages.slice(0, 10) : messages.slice(4);
    const survivors = messages.slice(4, 10);
    const retained = new Set<unknown>(survivors);
    expect(admitChatHistoryPages(state, [{ messages: initial }], "around")).toBe("messages");
    pane.render();
    const actualProps = expectDefined(pane.chatProps, "pane props");
    const props = threadProps(actualProps.paneId, state.sessionKey, state.chatMessages, {
      replyMessageAccess: actualProps.replyMessageAccess,
    });
    const container = transcriptContainer();
    const transcript = actualProps.transcript;
    const rerender = () => {
      render(renderChatThread(props, transcript), container);
      transcript.update();
    };
    onTestFinished(() => transcript.dispose());
    const preparation = vi.spyOn(chatMessage, "prepareMessageGroupFrame");
    onTestFinished(() => preparation.mockRestore());
    rerender();
    await flushDeferredRowPrune();
    const bubble = (message: (typeof messages)[number]) =>
      requireElement(container, `[data-message-text="${message.content}"]`);
    const before = survivors.map((message) => {
      const node = bubble(message);
      return {
        node,
        key: node.closest("[data-virtual-row-key]")?.getAttribute("data-virtual-row-key"),
      };
    });
    const boundaryBefore = expectDefined(
      preparation.mock.calls
        .map(([group]) => group)
        .find((group) => group.messages.some(({ message }) => message === survivors[0])),
      "first surviving user group",
    );
    const previousBoundaryId = direction === "older" ? undefined : "reply-fact-4";
    expect(boundaryBefore.replyPreviousMessageId).toBe(previousBoundaryId);
    preparation.mockClear();
    const retirement = vi.spyOn(transcriptResidency, "retireChatTranscriptSources");
    onTestFinished(() => {
      preparation.mockRestore();
      retirement.mockRestore();
    });
    try {
      expect(admitChatHistoryPages(state, [{ messages: incoming }], "around")).toBe("messages");
      expect(state.chatMessages).toEqual(incoming);
      expect(survivors.every((message) => state.chatMessages.includes(message))).toBe(true);
      pane.render();
      props.messages = state.chatMessages;
      props.replyMessageAccess = expectDefined(pane.chatProps, "pane props").replyMessageAccess;
      expect(pane.chatProps?.paneId).toBe(props.paneId);
      expect(pane.chatProps?.transcript).toBe(transcript);
      expect(retirement).toHaveBeenCalledExactlyOnceWith(
        props.paneId,
        transcript,
        state,
        initial.filter((message) => !retained.has(message)),
      );
      rerender();
      await flushDeferredRowPrune();
      for (const [index, message] of survivors.entries()) {
        const node = bubble(message);
        expect(node.textContent).toContain(message.content);
        expect(node.closest("[data-virtual-row-key]")?.getAttribute("data-virtual-row-key")).toBe(
          before[index]!.key,
        );
      }
      const incomingSources = new Set<unknown>(incoming);
      const prepared = preparation.mock.calls.flatMap(([group]) =>
        group.messages.map((entry) => entry.message),
      );
      expect(
        prepared.some((message) => incomingSources.has(message) && !retained.has(message)),
      ).toBe(true);
      const boundaryAfter = expectDefined(
        preparation.mock.calls
          .map(([group]) => group)
          .find((group) => group.messages.some(({ message }) => message === survivors[0])),
        "refreshed first surviving user group",
      );
      expect(boundaryAfter).not.toBe(boundaryBefore);
      expect(boundaryAfter.replyPreviousMessageId).toBe(
        direction === "older" ? "reply-fact-4" : undefined,
      );
      expect(boundaryBefore.replyPreviousMessageId).toBe(previousBoundaryId);
      // Boundary adjacency changes at 5; latest-assistant status changes at 10.
      // The complete interior turn 7–8 keeps every frame dependency unchanged.
      expect(prepared).toContain(survivors[5]);
      const unchanged = new Set<unknown>(survivors.slice(2, 4));
      for (const [index, message] of survivors.slice(2, 4).entries()) {
        expect.soft(bubble(message)).toBe(before[index + 2]!.node);
      }
      expect(prepared.filter((message) => unchanged.has(message))).toHaveLength(0);
    } finally {
      preparation.mockRestore();
      retirement.mockRestore();
    }
  },
);

it("keeps the reply-fact revision stable when a fresh message array still has no replies", () => {
  const { pane, state } = createRefreshChatPane();
  onTestFinished(() => pane.chatProps?.transcript.dispose());
  pane.render();
  const before = expectDefined(pane.chatProps, "pane props").replyMessageAccess;
  state.chatMessages = [...state.chatMessages];
  pane.render();
  const after = expectDefined(pane.chatProps, "pane props").replyMessageAccess;
  expect(after?.read("absent")).toBeUndefined();
  expect(expectDefined(after?.status, "reply status")("absent")).toBe("pending");
  expect(after?.revision).toBe(before?.revision);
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

const person = (id: string, name: string) => ({
  senderId: id,
  senderName: name,
  senderIdentity: { type: "profile", id },
});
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
) => ({
  role,
  content,
  timestamp,
  __openclaw: { id, ...openclaw },
});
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
  ["owned run", [prompt, unrelated, linkedAnswer], ["Alice"]],
  ["1:1 current prompt", [prompt, linkedAnswer], []],
  ["1:1 older prompt", [prompt, olderPrompt, linkedAnswer], ["Alice"]],
  ["legacy reply", [prompt, unrelated, answer()], []],
  ["unkeyed prompt", [turn("p2", "user", "hey hey", alice), unrelated, linkedAnswer], []],
  ["another run", [keyedPrompt("run-b"), unrelated, linkedAnswer], []],
  ["ambiguous owners", [duplicatePrompt, prompt, unrelated, linkedAnswer], []],
  ["channel mirror", [prompt, unrelated, mirroredAnswer], []],
  ["system turn answers older human", systemReply, ["Alice"]],
  ["off-page participant", ownPromptReply, ["Alice"], outsideParticipant],
  ["reordered owner identity", ownPromptReply, [], ownerParticipant],
])(
  "keeps cached reply attribution from the full conversation when %s",
  async (_name, messages, strips, session) => {
    const props = replyProps([...messages]);
    if (session) {
      props.transcriptMetadata = projectChatTranscriptMetadata({
        key: props.sessionKey,
        kind: "direct",
        updatedAt: 1,
        ...session,
      } as GatewaySessionRow);
    }
    const { container, rerender } = threadView(props);
    rerender(true);
    await flushDeferredRowPrune();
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
  const searchContainer = document.body.appendChild(document.createElement("div"));
  const threadContainer = document.body.appendChild(document.createElement("div"));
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
