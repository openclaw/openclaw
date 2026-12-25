import { expect, it, onTestFinished } from "vitest";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { nativeMessage } from "../chat-thread-fixtures.test-support.ts";
import { createTestTranscript } from "../chat-view.test-helpers.ts";
import { createChatThreadHarness } from "./chat-message-native.test-support.tsx";
import {
  flushDeferredRowPrune,
  threadProps,
  useTranscriptDom,
} from "./chat-transcript.test-support.ts";

useTranscriptDom();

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
          __openclaw: { senderId: "agent:main" },
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_spawn",
            sourceSessionKey: "agent:main:parent",
          },
        },
        { role: "assistant", content: "Workspace inspected", timestamp: 2_000 },
        nativeMessage("user", "What did you find?", 3_000, {
          senderId: "viewer",
          senderIdentity: { type: "profile", id: "viewer" },
        }),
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
    expect(container.querySelector(".chat-avatar.user")).not.toBeNull();
    props.selectedSession = { ...row, ...metadata };
    await rerender();
    if (hideAvatars) {
      expect(container.querySelector(".chat-avatar, .chat-author-avatar")).toBeNull();
    } else {
      expect(container.querySelector(".chat-avatar.user")).not.toBeNull();
    }
    expect(container.textContent).toContain("What did you find?");
    const userNames = container.querySelectorAll(".chat-group.user .chat-sender-name");
    expect(Array.from(userNames, (name) => name.textContent)).toEqual(["Molty"]);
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
