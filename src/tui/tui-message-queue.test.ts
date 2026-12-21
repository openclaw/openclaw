import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { QueuedMessages } from "./components/queued-messages.js";
import {
  createTuiMessageQueue,
  resolveTuiEffectiveQueueMode,
  shouldQueueTuiSlashCommand,
} from "./tui-message-queue.js";

describe("createTuiMessageQueue", () => {
  const main = { agentId: "main", sessionKey: "main" };
  const other = { agentId: "main", sessionKey: "work" };

  it("queues and drains FIFO per normalized session scope", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue({ kind: "message", text: "first", ...main });
    queue.enqueue({
      kind: "command",
      text: "/compact",
      agentId: "MAIN",
      sessionKey: "agent:main:main",
    });
    queue.enqueue({ kind: "message", text: "other session", ...other });

    expect(queue.count(main)).toBe(2);
    expect(queue.count(other)).toBe(1);
    expect(queue.shift(main)?.text).toBe("first");
    expect(queue.shift(main)?.text).toBe("/compact");
    expect(queue.shift(main)).toBeUndefined();
    expect(queue.peek(other)?.text).toBe("other session");
  });

  it("migrates queued entries when a session alias resolves", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue({ kind: "message", text: "carry over", agentId: "main", sessionKey: "alias" });
    queue.migrateSession(
      { agentId: "main", sessionKey: "alias" },
      { agentId: "main", sessionKey: "resolved" },
    );

    expect(queue.hasQueued({ agentId: "main", sessionKey: "alias" })).toBe(false);
    expect(queue.list({ agentId: "main", sessionKey: "resolved" }).map((e) => e.text)).toEqual([
      "carry over",
    ]);
  });

  it("recalls messages ahead of an existing draft while preserving shell commands unless empty", () => {
    const queue = createTuiMessageQueue();
    queue.enqueue({ kind: "message", text: "one", ...main });
    queue.enqueue({ kind: "local-shell", text: "!git status", ...main });
    queue.enqueue({ kind: "command", text: "/compact", ...main });

    const firstRecall = queue.recallForEditor(main, "draft");
    expect(firstRecall?.recalledText).toBe("one\n/compact\ndraft");
    expect(queue.list(main).map((entry) => entry.text)).toEqual(["!git status"]);

    expect(queue.recallForEditor(main, "nonempty")).toBeNull();
    expect(queue.list(main).map((entry) => entry.text)).toEqual(["!git status"]);

    const shellRecall = queue.recallForEditor(main, "");
    expect(shellRecall?.recalledText).toBe("!git status");
    expect(queue.hasQueued(main)).toBe(false);
  });

  it("classifies immediate TUI commands vs queued forwarded slash commands", () => {
    for (const immediate of [
      "/stop",
      "/abort",
      "/btw quick check",
      "/followup later",
      "/queue steer",
      "/help",
      "/model openai/gpt-5",
      "/think high",
      "/fast on",
      "/settings",
      "/session work",
      "/new",
      "/reset",
      "/exit",
      "/gateway-status",
    ]) {
      expect(shouldQueueTuiSlashCommand(immediate), immediate).toBe(false);
    }
    for (const queued of ["/compact", "/status", "/commands", "/review pr-1"]) {
      expect(shouldQueueTuiSlashCommand(queued), queued).toBe(true);
    }
  });

  it("resolves effective queue mode from TUI override, session, server effective mode, and config", () => {
    expect(resolveTuiEffectiveQueueMode({})).toBe("steer");
    expect(
      resolveTuiEffectiveQueueMode({
        config: { messages: { queue: { mode: "followup" } } },
      }),
    ).toBe("followup");
    expect(
      resolveTuiEffectiveQueueMode({
        config: { messages: { queue: { mode: "followup", byChannel: { webchat: "collect" } } } },
      }),
    ).toBe("collect");
    expect(
      resolveTuiEffectiveQueueMode({
        effectiveMode: "followup",
        config: { messages: { queue: { mode: "steer" } } },
      }),
    ).toBe("followup");
    expect(
      resolveTuiEffectiveQueueMode({
        sessionMode: "steer",
        effectiveMode: "followup",
      }),
    ).toBe("steer");
    expect(
      resolveTuiEffectiveQueueMode({
        override: "queue",
        sessionMode: "steer",
      }),
    ).toBe("followup");
    expect(
      resolveTuiEffectiveQueueMode({
        override: "steer",
        sessionMode: "followup",
      }),
    ).toBe("steer");
  });
});

describe("QueuedMessages", () => {
  it("renders empty when no entries exist and shows up to three sanitized previews with overflow", () => {
    const view = new QueuedMessages();
    expect(view.render(80)).toEqual([]);

    view.setEntries([
      { id: 1, kind: "message", text: "first\u001b[31m item", agentId: "main", sessionKey: "main" },
      { id: 2, kind: "message", text: "second\nline", agentId: "main", sessionKey: "main" },
      { id: 3, kind: "local-shell", text: "!git status", agentId: "main", sessionKey: "main" },
      { id: 4, kind: "command", text: "/compact", agentId: "main", sessionKey: "main" },
    ]);

    const lines = view.render(100).map((line) => stripVTControlCharacters(line));
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain("Queued (4)");
    expect(lines[1]).toContain("› first item");
    expect(lines[2]).toContain("› second line");
    expect(lines[3]).toContain("› !git status");
    expect(lines[4]).toContain("… +1 more");
  });
});
