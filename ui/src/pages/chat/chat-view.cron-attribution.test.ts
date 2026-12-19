// @vitest-environment jsdom

import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { createChatProps, disposeChatView, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import type { ChatProps } from "./chat-view.tsx";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);

function renderChatView(overrides: Partial<ChatProps>) {
  const container = createComposerContainer();
  const props = createChatProps(overrides);
  onTestFinished(async () => {
    await vi.dynamicImportSettled();
    props.transcript.dispose();
    disposeChatView(container);
    resetChatViewState();
    resetTranscriptTestDom();
  });
  renderChatPropsInto(container, props);
  return container;
}

describe("recorded automation input attribution", () => {
  it.each(["agent:main:cron:daily:run:execution", "agent:main:main"])(
    "keeps compact automation input outside the completed run: %s",
    async (sourceSessionKey) => {
      const container = renderChatView({
        sessionKey: "agent:main:main",
        messages: [
          {
            role: "assistant",
            content: "Check the queue.",
            timestamp: 1_000,
            provenance: {
              kind: "internal_system",
              sourceTool: "cron",
              jobId: "daily",
              runId: "execution",
              sourceSessionKey,
            },
            senderLabel: "Forwarded from Daily report",
            senderSession: { sessionKey: sourceSessionKey, agentId: "main", label: "Daily report" },
            __openclaw: {
              id: "cron-input",
              seq: 1,
              idempotencyKey: "cron-logical:user",
              turnBoundary: true,
            },
          },
          {
            role: "assistant",
            content: "The queue is clear.",
            timestamp: 2_000,
            phase: "final_answer",
            __openclaw: { id: "cron-answer", seq: 2, runId: "execution" },
          },
        ],
      });
      await flushDeferredRowPrune();
      await waitForSolid(() => {
        expect(container.querySelector(".chat-session-activity summary")?.textContent).toContain(
          "Daily report",
        );
        expect(container.textContent).toContain("The queue is clear.");
      });

      expect(container.querySelectorAll(".chat-group--forwarded")).toHaveLength(0);
      const forwarded = expectDefined(
        container.querySelector(".chat-session-activity"),
        "automation input",
      );
      expect(forwarded.querySelector("summary")?.textContent).toContain("Daily report");
      expect(forwarded.closest(".chat-agent-run-frame")).toBeNull();
      expect(forwarded.textContent).not.toContain("Check the queue.");
      expect(forwarded.textContent).not.toContain("The queue is clear.");
      expect(container.textContent).toContain("The queue is clear.");
    },
  );
});
