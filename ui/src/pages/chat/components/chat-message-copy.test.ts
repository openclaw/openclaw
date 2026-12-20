/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { resolveFailedInputText } from "../chat-failed-input.ts";
import { createState as createChatState } from "../chat-gateway.test-support.ts";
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

it("keeps submitted-text copy on recovery cards but never on compact failure alerts", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const container = document.createElement("div");
  const text = "Compare **these** notes.\nKeep the second line.";
  const message = {
    role: "user",
    content: text,
    idempotencyKey: "run-notes:user",
    __openclaw: {
      id: "notes",
      seq: 2,
      senderId: "riley",
      senderIdentity: { type: "profile", id: "riley" },
    },
  };
  // A newer user turn can arrive before the older failure receipt.
  const newer = {
    ...message,
    idempotencyKey: "run-later:user",
    __openclaw: { ...message["__openclaw"], id: "later", seq: 3 },
  };
  expect(resolveFailedInputText([message, newer], "run-notes", "riley")).toBeUndefined();
  expect(resolveFailedInputText([message, message], "run-notes", "riley")).toBeUndefined();
  expect(resolveFailedInputText([message], "stale-run", "riley")).toBeUndefined();
  document.body.append(container);
  const sessionKey = "agent:main:main";
  const sessionId = "test-session";
  const props = {
    allowTextRecovery: true,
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
    recovery: {
      sessionKey,
      userId: "riley",
      connected: true,
      failureActionsRunId: "run-notes",
      messages: [message],
      selectedSession: { key: sessionKey, sessionId, kind: "direct" },
      historyState: createChatState({ sessionKey, currentSessionId: sessionId }),
    },
  } satisfies ChatNoticeProps;
  const view = mountSolid<ChatNoticeProps>(ChatFailedReply, props, container);
  const copy = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent === "Copy message text",
  );
  expect(copy).toBeDefined();
  copy!.click();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  view.update({ ...props, recovery: { ...props.recovery, sessionKey: "agent:main:other" } });
  expect(container.textContent).not.toContain("Copy message text");
  copy!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(writeText).toHaveBeenCalledTimes(1);
  view.update({ ...props, recovery: { ...props.recovery, messages: [message, newer] } });
  expect(container.textContent).not.toContain("Copy message text");
  const title = "The session ended before the reply was saved.";
  view.update({
    ...props,
    item: {
      ...props.item,
      runError: { ...props.item.runError, summaryAsTitle: true, presentation: { title } },
    },
  });
  expect(container.textContent?.trim()).toBe(title);
  view.dispose();
  container.remove();
});

it.each([
  ["another author", { senderIdentity: { type: "profile", id: "someone-else" } }],
  ["an agent", { senderIdentity: { type: "agent", id: "riley" } }],
  ["an unattributed row", { senderIdentity: undefined }],
  ["a truncated row", { truncated: true }],
  ["conflicting run IDs", { runId: "other" }],
  ["imported history", { importedFrom: "cli" }],
])("does not advertise submitted-text recovery for %s", (_name, override) => {
  const message = {
    role: "user",
    content: "Visible transcript text",
    idempotencyKey: "run-notes:user",
    __openclaw: {
      id: "notes",
      seq: 2,
      senderId: "riley",
      senderIdentity: { type: "profile", id: "riley" },
      ...(override as object),
    },
  };
  expect(resolveFailedInputText([message], "run-notes", "riley")).toBeUndefined();
});
