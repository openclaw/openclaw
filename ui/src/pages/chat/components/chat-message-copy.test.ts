/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { resolveFailedInputId } from "../chat-message-recovery.ts";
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

it("copies only the submitted text of the explicitly selected own message", () => {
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
    __openclaw: { ...message.__openclaw, id: "later", seq: 3 },
  };
  expect(resolveFailedInputId([message, newer], "run-notes", "riley")).toBeUndefined();
  expect(resolveFailedInputId([message, message], "run-notes", "riley")).toBeUndefined();
  expect(resolveFailedInputId([message], "stale-run", "riley")).toBeUndefined();
  mountSolid(
    MessageGroup,
    {
      group: createMessageGroup(message, "user"),
      options: {
        showReasoning: true,
        showToolCalls: true,
        userId: "riley",
        recoveryInputId: resolveFailedInputId([message], "run-notes", "riley"),
        sessionKey: "agent:main:main",
      },
    },
    container,
  );
  const copy = container.querySelector<HTMLButtonElement>('button[aria-label="Copy message text"]');
  expect(copy).not.toBeNull();
  copy!.click();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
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
  expect(resolveFailedInputId([message], "run-notes", "riley")).toBeUndefined();
});
