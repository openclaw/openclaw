/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { ChatFailedReply } from "./chat-failed-reply.tsx";
import { MessageGroup } from "./chat-message-group-view.tsx";
import { createMessageGroup } from "./chat-message.test-support.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("message copy actions", () => {
  it.each(["user", "assistant"])(
    "keeps Copy on a shortened %s row without a recovery path",
    (role) => {
      const container = document.createElement("div");
      mountSolid(
        MessageGroup,
        {
          group: createMessageGroup(
            {
              role,
              content: "First line\n...(truncated)...",
              __openclaw: { id: "message-1", truncated: true, reason: "display-cap" },
            },
            role,
          ),
          options: { showReasoning: true, showToolCalls: true },
        },
        container,
      );
      expect(container.textContent).toContain("First line");
      expect(container.querySelector('button[aria-label="Copy as markdown"]')).not.toBeNull();
    },
  );

  it.each(["user", "assistant"])(
    "copies each %s message's full markdown without Reply enabled",
    (role) => {
      vi.useFakeTimers();
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const container = document.createElement("div");
      const texts = ["First **message**.", `${"Long prompt 😀\n".repeat(100)}Final line.`];
      const messages = texts.map((content, index) => ({
        key: `copy-message-${index}`,
        message: { role, content, timestamp: index + 1 },
      }));
      mountSolid(
        MessageGroup,
        {
          group: createMessageGroup(messages[0]!.message, role, { messages }),
          options: {
            showReasoning: true,
            showToolCalls: true,
          },
        },
        container,
      );

      const buttons = container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Copy as markdown"]',
      );
      expect(buttons).toHaveLength(texts.length);
      buttons.forEach((button, index) => {
        button.click();
        expect(writeText).toHaveBeenNthCalledWith(index + 1, texts[index]);
      });
    },
  );
});

it("does not offer submitted-text copy on cards or compact failure alerts", () => {
  const container = document.createElement("div");
  const props = {
    item: {
      kind: "notice",
      key: "failure",
      text: "",
      timestamp: 1,
      label: "",
      runError: {
        runId: "run-notes",
        summary: "Not sent",
        presentation: {
          title: "No reply received",
          description: "The provider returned no reply.",
        },
      },
    },
  } satisfies ChatNoticeProps;
  const view = mountSolid<ChatNoticeProps>(ChatFailedReply, props, container);
  expect(container.querySelector(".chat-run-failure__description")?.textContent).toBe(
    "The provider returned no reply.",
  );
  expect(container.querySelectorAll("button")).toHaveLength(0);
  const title = "The session ended before the reply was saved.";
  view.update({
    ...props,
    item: {
      ...props.item,
      runError: { ...props.item.runError, summaryAsTitle: true, presentation: { title } },
    },
  });
  expect(container.textContent?.trim()).toBe(title);
  expect(container.querySelectorAll("button")).toHaveLength(0);
  view.dispose();
});
