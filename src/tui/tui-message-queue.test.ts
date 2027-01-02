import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { isTuiCommandImmediateWhileBusy } from "./commands.js";
import { QueuedMessages } from "./components/queued-messages.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import {
  createTuiMessageQueue,
  resolveTuiBusyEnterPolicy,
  type TuiQueuedEntry,
} from "./tui-message-queue.js";
import { resolveEditorSubmitAction } from "./tui-submit.js";

const main = { agentId: "main", sessionKey: "main" };
const work = { agentId: "main", sessionKey: "work" };

function image(fileName: string): TuiPendingImageAttachment {
  return {
    fileName,
    mimeType: "image/png",
    content: "",
    sizeBytes: 1,
    width: 1,
    height: 1,
  } as TuiPendingImageAttachment;
}

function entry(raw: string, overrides: Partial<TuiQueuedEntry> = {}): TuiQueuedEntry {
  return {
    action: resolveEditorSubmitAction(raw),
    raw,
    text: raw.trim(),
    attachments: [],
    ...main,
    ...overrides,
  };
}

describe("createTuiMessageQueue", () => {
  it("keeps FIFO order per session across key aliases", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("first"));
    queue.enqueue(entry("/compact", { agentId: "MAIN", sessionKey: "agent:main:main" }));
    queue.enqueue(entry("elsewhere", work));

    expect(queue.shift(main)?.text).toBe("first");
    expect(queue.shift(main)?.text).toBe("/compact");
    expect(queue.shift(main)).toBeUndefined();
    expect(queue.takeAll().map(({ text }) => text)).toEqual(["elsewhere"]);
  });

  it("puts an unsent entry back at the front and pauses only its session", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("first"));
    queue.enqueue(entry("second"));
    queue.enqueue(entry("elsewhere", work));
    const first = queue.shift(main);
    queue.restoreUnsent(first ?? entry("missing"));

    expect(queue.list(main).map(({ text }) => text)).toEqual(["first", "second"]);
    expect(queue.isPaused(main)).toBe(true);
    expect(queue.isPaused(work)).toBe(false);
  });

  it("moves entries when a session alias resolves", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("carry over", { sessionKey: "alias" }));
    queue.migrateSession({ ...main, sessionKey: "alias" }, work);

    expect(queue.list({ ...main, sessionKey: "alias" })).toEqual([]);
    expect(queue.list(work)).toMatchObject([{ text: "carry over", ...work }]);
  });

  it.each([" !printf recall-proof", "/exit\n", "!printf pasted\n"])(
    "recalls %j as the same chat text it was queued as",
    (raw) => {
      const queue = createTuiMessageQueue();
      queue.enqueue(entry(raw));
      const recalled = queue.recallForEditor(main, "", 10)?.raw;

      expect(recalled).toBe(raw);
      expect(resolveEditorSubmitAction(recalled ?? "")).toBe("message");
    },
  );

  it.each(["/new", "!note"])("can recall onto an edited literal draft %j", (draft) => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("queued"));
    expect(queue.recallForEditor(main, draft, 10)).toBeUndefined();
    expect(queue.recallForEditor(main, draft, 10, "message")).toMatchObject({
      action: "message",
      raw: `queued\n${draft}`,
    });
  });

  it("keeps the submitted action for identical message and command text", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("/new"));
    queue.enqueue(entry("/new", { action: "message" }));
    expect(queue.recallForEditor(main, "", 10)).toMatchObject({ raw: "/new", action: "message" });
    expect(queue.recallForEditor(main, "", 10)).toMatchObject({ raw: "/new", action: "command" });
  });

  it("recalls trailing messages together but commands and shell lines one at a time", () => {
    const queue = createTuiMessageQueue();
    for (const raw of ["one", "/compact", "!git status", "!git diff", "two", "three"]) {
      queue.enqueue(entry(raw));
    }

    expect(queue.recallForEditor(main, "!draft", 10)).toBeUndefined();
    expect(queue.recallForEditor(main, "draft", 10)?.raw).toBe("two\nthree\ndraft");
    expect(queue.recallForEditor(main, "draft", 10)).toBeUndefined();
    expect(queue.recallForEditor(main, "", 10)?.raw).toBe("!git diff");
    expect(queue.recallForEditor(main, "", 10)?.raw).toBe("!git status");
    expect(queue.recallForEditor(main, "", 10)?.raw).toBe("/compact");
    expect(queue.recallForEditor(main, "", 10)?.raw).toBe("one");
  });

  it("recalls only messages whose images fit in the editor", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue(entry("older", { attachments: [image("a.png"), image("b.png")] }));
    queue.enqueue(entry("newer", { attachments: [image("c.png")] }));

    expect(queue.recallForEditor(main, "", 0)).toBeUndefined();
    expect(queue.recallForEditor(main, "", 2)).toMatchObject({
      raw: "newer",
      attachments: [{ fileName: "c.png" }],
    });
    expect(queue.list(main)).toHaveLength(1);
  });
});

it.each([
  ["auto", undefined, { holdLocally: false }],
  ["auto", "steer", { holdLocally: false }],
  ["auto", "collect", { holdLocally: false }],
  ["auto", "interrupt", { holdLocally: false }],
  ["auto", "followup", { holdLocally: true }],
  ["steer", undefined, { holdLocally: false }],
  ["steer", "steer", { holdLocally: false }],
  ["steer", "collect", { holdLocally: false, queueMode: "steer" }],
  ["queue", undefined, { holdLocally: true }],
  ["queue", "followup", { holdLocally: true }],
  ["queue", "steer", { holdLocally: true, queueMode: "followup" }],
] as const)("resolves Busy Enter %s with effective mode %s", (preference, effective, expected) => {
  expect(resolveTuiBusyEnterPolicy(preference, effective)).toEqual(expected);
});

it("runs approvals, steering, and status during a turn but queues turn-starting commands", () => {
  for (const command of [
    "/approve 123 allow-once",
    "/steer use the other file",
    "/status",
    "/stop",
    "/btw quick check",
    "/queue steer",
    "/model openai/gpt-5",
    "/exit",
  ]) {
    expect(isTuiCommandImmediateWhileBusy(command, false), command).toBe(true);
  }
  for (const command of ["/compact", "/review pr-1", "/skill review"]) {
    expect(isTuiCommandImmediateWhileBusy(command, false), command).toBe(false);
  }
  expect(isTuiCommandImmediateWhileBusy("/compact", true)).toBe(true);
});

it("renders no rows when empty and at most three sanitized previews", () => {
  const view = new QueuedMessages();
  expect(view.render(80)).toEqual([]);

  view.setEntries([
    entry("first\u001b[31m item"),
    entry("second\nline", { attachments: [image("shot.png")] }),
    entry("!git status"),
    entry("/compact"),
  ]);
  const rows = () => view.render(100).map((row) => stripVTControlCharacters(row).trim());
  expect(rows()).toEqual([
    "Queued (4) · Up to edit · Ctrl+Enter or Ctrl+X Ctrl+S to send now",
    "› first item",
    "› second line [shot.png]",
    "› !git status",
    "… +1 more",
  ]);

  view.setEntries([entry("held")], true);
  expect(rows()[0]).toContain("Queued (1) · Paused");
  expect(view.render(20).every((row) => stripVTControlCharacters(row).length <= 20)).toBe(true);
  expect(view.render(20)).toBe(view.render(20));
});
