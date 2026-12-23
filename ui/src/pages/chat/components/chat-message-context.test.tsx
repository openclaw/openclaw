import { describe, expect, it } from "vitest";
import { formatChatWorkContext } from "../../../../../src/chat/work-context.js";
import { extractText } from "../../../lib/chat/message-extract.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { normalizeStoredQueueItem } from "../../../lib/chat/outbox-store-codec.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { buildLocalUserMessage } from "../user-message-content.ts";
import { MessageWorkContext } from "./chat-message-context-view.tsx";

const snapshot = {
  page: "review:board",
  detail: { filter: "stuck" },
  title: "Parser work",
  file: "src/parser.ts",
  selection: "<img src=x onerror=alert(1)>",
};
const text = "Please explain this";

describe("attached message context", () => {
  it.each(["optimistic", "history", "pasted"])(
    "distinguishes attached context from pasted text for %s messages",
    (source) => {
      const message =
        source === "optimistic"
          ? buildLocalUserMessage({ text, workContext: snapshot, createdAt: 123 })
          : {
              role: "user",
              content: text + "\n\n" + formatChatWorkContext(snapshot),
              ...(source === "history" ? { __openclaw: { workContext: { snapshot, text } } } : {}),
            };
      const { container } = mountSolid(() => <MessageWorkContext message={message} />);
      if (source === "pasted") {
        expect(extractText(message)).toBe(text + "\n\n" + formatChatWorkContext(snapshot));
        expect(container.querySelector("details")).toBeNull();
        return;
      }
      expect(extractText(message)).toBe(text);
      expect(normalizeMessage(message).content).toEqual([{ type: "text", text }]);
      const details = container.querySelector("details")!;
      expect(details.open).toBe(false);
      expect(details.querySelector("summary")?.textContent).toContain("Parser work");
      expect(details.querySelector("dl")?.textContent).toContain(snapshot.title);
      expect(details.querySelector("pre")?.textContent).toBe(JSON.stringify(snapshot, null, 2));
      expect(container.querySelector("img")).toBeNull();
    },
  );

  it("leaves automatic context out of a sent message and keeps it in the outbox", () => {
    const workContext = { ...snapshot, automatic: true };
    const message = buildLocalUserMessage({ text, workContext, createdAt: 123 });
    const { container } = mountSolid(() => <MessageWorkContext message={message} />);
    expect(extractText(message)).toBe(text);
    expect(container.querySelector("details")).toBeNull();
    expect(
      normalizeStoredQueueItem({ id: "queued", text, createdAt: 123, workContext }),
    ).toMatchObject({ workContext });
  });

  it("keeps untitled context identifiable and inspectable", () => {
    const message = buildLocalUserMessage({
      text,
      workContext: { page: "review:board" },
      createdAt: 123,
    });
    const { container } = mountSolid(() => <MessageWorkContext message={message} />);
    expect(container.querySelector("summary")?.textContent).toContain("Context attached");
    expect(container.querySelector("dd")?.textContent).toBe("review:board");
  });

  it("restores a captured outbox snapshot and retains a damaged row for explicit recovery", () => {
    const input = { id: "queued", text, createdAt: 123, workContext: snapshot };
    const storedJson = JSON.stringify(input);
    expect(normalizeStoredQueueItem(JSON.parse(storedJson))).toMatchObject(input);
    expect(normalizeStoredQueueItem({ ...input, workContext: { page: 42 } })).toMatchObject({
      text,
      sendState: "failed",
      workContextUnavailable: true,
    });
  });
});
