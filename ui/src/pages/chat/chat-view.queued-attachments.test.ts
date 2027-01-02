/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView } from "./chat-view.test-helpers.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";

useTranscriptDom(resetChatViewState);

describe("retained input navigation", () => {
  it.each([
    {
      type: "attachment",
      attachment: { kind: "document", label: "installation.pdf", url: "/media/installation.pdf" },
    },
    {
      type: "attachment_error",
      attachment: { kind: "video", label: "walkthrough.mp4", code: "file-not-found" },
    },
  ])("names a queued $attachment.kind attachment without message text", async (content) => {
    const historyState = makeChatHost({ currentSessionId: "attachment-session" });
    applyChatPendingInputs(historyState, {
      total: 1,
      items: [
        {
          id: "attachment-input",
          runId: "attachment-run",
          acceptedAt: 1,
          state: "queued",
          queued: true,
          message: { role: "user", content: [content] },
        },
      ],
    });
    const container = renderChatView({ historyState });
    await waitForSolid(() =>
      expect(container.querySelector(".chat-queue__text")?.textContent).toBe(
        content.attachment.label,
      ),
    );
    expect(container.querySelector(".chat-group.user")).toBeNull();
  });

  it("keeps a steer paused by Stop in the queue with Resume", async () => {
    const historyState = makeChatHost({ currentSessionId: "stopped-session" });
    applyChatPendingInputs(historyState, {
      total: 1,
      items: [
        {
          id: "stopped-input",
          runId: "stopped-run",
          acceptedAt: 1,
          state: "queued",
          queued: true,
          paused: true,
          steerNow: { status: "blocked", tools: [] },
          message: { role: "user", content: "Run this next" },
        },
      ],
    });
    const container = renderChatView({ historyState, onQueueResume: () => {} });
    await waitForSolid(() =>
      expect(container.querySelector(".chat-queue__paused-title")?.textContent).toBe(
        "Queue paused",
      ),
    );
    expect(container.querySelector(".chat-queue__resume")).not.toBeNull();
    expect(container.querySelector(".chat-queue__text")?.textContent).toBe("Run this next");
    expect(container.querySelector(".chat-group.user")).toBeNull();
  });
});
