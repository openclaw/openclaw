import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { subagentCompletionMessage } from "../../../../../src/shared/subagent-completion.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { makeMessage } from "../chat-thread.test-support.ts";
import { createTestTranscript } from "../chat-view.test-helpers.ts";
import { createChatThreadHarness } from "./chat-message-native.test-support.tsx";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);

it("keeps a late subagent receipt in the activity log until an actual reply arrives", async () => {
  const question = makeMessage("question", 1, {
    role: "user",
    runId: "initial",
    content: "Check the workspace.",
  });
  const answer = makeMessage("answer", 2, {
    runId: "initial",
    content: "I will follow up when the check finishes.",
    stopReason: "stop",
  });
  const receipt = subagentCompletionMessage(makeMessage("receipt", 3, { runId: "follow-up" }), [
    { runId: "child", sessionKey: "agent:main:subagent:check", label: "Workspace check" },
  ]);
  const props = threadProps("late-receipt", "agent:main:dashboard:late-receipt", [
    question,
    answer,
    receipt,
  ]);
  props.selectedSession = {
    key: props.sessionKey,
    kind: "group",
    updatedAt: 1_000,
    reasoningLevel: "on",
  };
  props.showThinking = true;
  props.showToolCalls = true;
  const transcript = createTestTranscript(props.paneId);
  const container = document.body.appendChild(document.createElement("div"));
  const view = createChatThreadHarness(container, transcript);
  onTestFinished(() => {
    view.unmount();
    transcript.dispose();
  });
  const render = async () => {
    view.render(props);
    transcript.update();
    await flushDeferredRowPrune();
  };
  const receiptGroup = () =>
    container.querySelector(".chat-tool-msg-collapse--completion")?.closest(".chat-group");
  const thinkingGroup = () => container.querySelector(".chat-reasoning")?.closest(".chat-group");
  transcript.start();
  await render();
  const activity = receiptGroup();
  expect(activity?.textContent).toContain("Workspace check finished");
  expect(activity?.querySelector(":scope > .chat-avatar, :scope > .chat-group-footer")).toBeNull();

  props.runId = "follow-up";
  props.runActive = true;
  props.runWorking = true;
  props.streamStartedAt = 40;
  props.stream = "";
  props.reasoning = {
    runId: "follow-up",
    items: [{ itemId: "check-result", text: "Checking the reported result.", startedAt: 40 }],
  };
  await render();
  expect(thinkingGroup()?.textContent).toContain("Checking the reported result.");
  expect(thinkingGroup()?.querySelector(":scope > .chat-avatar")).toBeNull();

  props.stream = "The workspace check is complete.";
  await render();
  expect(thinkingGroup()?.textContent).toContain(props.stream);
  expect(thinkingGroup()?.querySelector(":scope > .chat-avatar")).not.toBeNull();

  props.runId = null;
  props.runActive = false;
  props.runWorking = false;
  props.stream = null;
  props.reasoning = null;
  props.messages = [
    ...props.messages,
    makeMessage("follow-up", 4, {
      runId: "follow-up",
      content: "The workspace check is complete.",
      stopReason: "stop",
    }),
  ];
  await render();
  const reply = receiptGroup();
  expect(reply?.textContent).toContain("The workspace check is complete.");
  expect(reply?.querySelector(":scope > .chat-avatar")).not.toBeNull();
  expect(reply?.querySelector(":scope > .chat-group-footer")).not.toBeNull();
});

it.each([
  { metadata: { classification: "subagent" as const }, hideAvatars: true },
  { metadata: { spawnedBy: "agent:main:parent" }, hideAvatars: false },
])(
  "uses session identity for author avatars when metadata arrives: %j",
  async ({ metadata, hideAvatars }) => {
    const props = threadProps(
      "spawn-metadata",
      "agent:main:dashboard:01234567-89ab-cdef-0123-456789abcdef",
      [
        {
          role: "user",
          content: "Inspect the workspace",
          timestamp: 1_000,
          __openclaw: { senderId: "viewer", senderIdentity: { type: "profile", id: "viewer" } },
        },
        { role: "assistant", content: "Workspace inspected", timestamp: 2_000 },
      ],
    );
    props.userId = "viewer";
    props.userName = "Example User";
    const row: GatewaySessionRow = {
      key: props.sessionKey,
      kind: "direct",
      updatedAt: 1_000,
      parentSessionKey: "agent:main:parent",
    };
    props.selectedSession = row;
    const transcript = createTestTranscript();
    const container = document.body.appendChild(document.createElement("div"));
    const view = createChatThreadHarness(container, transcript);
    onTestFinished(() => view.unmount());
    const rerender = async () => {
      view.render(props);
      transcript.update();
      await flushDeferredRowPrune();
    };
    await rerender();
    transcript.start();
    // Navigation ancestry alone also describes human-created forks.
    expect(container.querySelector(".chat-avatar.user")).not.toBeNull();
    props.selectedSession = { ...row, ...metadata };
    await rerender();
    if (hideAvatars) {
      expect(container.querySelector(".chat-avatar, .chat-author-avatar")).toBeNull();
    } else {
      expect(container.querySelector(".chat-avatar.user")).not.toBeNull();
    }
    expect(container.querySelector(".chat-group.user .chat-sender-name")).toBeNull();
    expect(container.querySelector(".chat-group.assistant .chat-sender-name")?.textContent).toBe(
      "Molty",
    );
    expect(container.textContent).toContain("Workspace inspected");
    transcript.dispose();
  },
);

it("hides avatars and the unknown sender label before a subagent row loads", async () => {
  const props = threadProps("spawn-key", "agent:main:subagent:child", [
    { role: "user", content: "Inspect the workspace", timestamp: 1_000 },
    { role: "assistant", content: "Workspace inspected", timestamp: 2_000 },
  ]);
  props.userId = "viewer";
  props.userName = "Example User";
  const transcript = createTestTranscript();
  const container = document.body.appendChild(document.createElement("div"));
  const view = createChatThreadHarness(container, transcript);
  onTestFinished(() => view.unmount());
  view.render(props);
  transcript.update();
  transcript.start();
  await flushDeferredRowPrune();
  const userGroup = container.querySelector(".chat-group.user");
  expect(userGroup?.textContent).toContain("Inspect the workspace");
  expect(container.querySelector(".chat-avatar, .chat-author-avatar")).toBeNull();
  expect(userGroup?.querySelector(".chat-sender-name")).toBeNull();
  expect(container.querySelector(".chat-group.assistant .chat-sender-name")?.textContent).toBe(
    "Molty",
  );
  transcript.dispose();
});
