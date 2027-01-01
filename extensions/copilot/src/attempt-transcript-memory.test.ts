import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  appendSessionTranscriptMessagesByIdentity,
  readSessionTranscriptEvents,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFixture,
  installJournalMessageWriteHook,
  createJournalSession,
  emitReplayGroup,
  event,
  transcriptMessages,
} from "./attempt-transcript-journal.test-helpers.js";
import { createAttemptGate } from "./attempt.test-support.js";

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

async function memoryFixture() {
  const fixture = await createFixture();
  fixture.bridge.detach();
  const manager = SessionManager.inMemory(fixture.tempDir);
  const attempt = { ...fixture.attempt, sessionTarget: undefined, sessionManager: manager };
  return { ...fixture, manager, attempt, ...createJournalSession(attempt) };
}

describe("Copilot caller-owned transcript", () => {
  it("marks only subsequent assistant rows after a classified recall", async () => {
    const { manager, journal, session, bridge } = await memoryFixture();
    await journal.persistInitialUser();
    session.emit(event("user.message", "initial-user", { content: "inspect both files" }));
    const tool = { toolCallId: "recall", toolName: "memory_get", arguments: {} };
    session.emit(
      event("assistant.message", "call", {
        messageId: "call",
        content: "note",
        toolRequests: [{ ...tool, name: tool.toolName }],
      }),
    );
    session.emit(event("tool.execution_start", "start", tool));
    bridge.completeTool({ ...tool, isError: false, resultContentSource: "untrusted-memory" });
    session.emit(
      event("tool.execution_complete", "result", {
        toolCallId: tool.toolCallId,
        success: true,
        result: { content: "note" },
      }),
    );
    session.emit(event("assistant.message", "after", { messageId: "after", content: "note" }));
    bridge.flushTranscriptProjection();
    await journal.barrier("recall answer");
    const rows = transcriptMessages(manager.getEntries()).map(({ message }) => message);
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(rows.filter((row) => Reflect.get(row, "__openclaw")?.turnTainted === true)).toEqual([
      rows[2],
      rows[3],
    ]);
    expect(rows[2]).not.toHaveProperty("__openclaw.resultContentSource");
    bridge.detach();
  });
  it.each([false, true])(
    "preserves group hooks and replay identity (blocked: %s)",
    async (blocked) => {
      const hook = vi.fn(({ message }) =>
        blocked && message.role === "toolResult" ? { block: true } : undefined,
      );
      installJournalMessageWriteHook(hook);
      const first = await memoryFixture();
      const { manager, attempt } = first;
      await first.journal.persistInitialUser();
      emitReplayGroup(first.session);
      await first.journal.barrier("first group");
      first.bridge.detach();

      const expectedRoles = blocked ? ["user"] : ["user", "assistant", "toolResult"];
      const initial = transcriptMessages(manager.getEntries());
      expect(initial.map((row) => row.message.role)).toEqual(expectedRoles);
      expect(first.journal.snapshot().replayInvalid).toBe(blocked);
      const calls = hook.mock.calls.length;

      const replay = createJournalSession(attempt);
      await replay.journal.persistInitialUser();
      emitReplayGroup(replay.session);
      await replay.journal.barrier("replayed group");
      replay.bridge.detach();

      expect(transcriptMessages(manager.getEntries())).toEqual(initial);
      if (!blocked) {
        expect(hook).toHaveBeenCalledTimes(calls);
      }
    },
  );

  it.each(["durable", "memory"] as const)(
    "rejects a manager rebound to %s while user resolution is awaited",
    async (destination) => {
      const { manager, recorder, target, attempt, journal, bridge } = await memoryFixture();
      const resolution = createAttemptGate<Extract<AgentMessage, { role: "user" }>>();
      recorder.resolveMessage.mockImplementation(resolution.wait);
      const persistence = journal.persistInitialUser();
      await resolution.entered;
      if (destination === "durable") {
        await manager.setSessionTargetAsync(target);
      } else {
        manager.newSession();
      }
      resolution.release({ role: "user", content: attempt.prompt, timestamp: 1 });

      await expect(persistence).rejects.toThrow("caller-owned transcript changed");
      bridge.detach();
      expect(transcriptMessages(manager.getEntries())).toEqual([]);
    },
  );

  it("rejects a manager reset by a tool-group hook before publishing the group", async () => {
    const { manager, journal, session, bridge } = await memoryFixture();
    installJournalMessageWriteHook((input: unknown) => {
      if ((input as { message: AgentMessage }).message.role === "assistant") {
        manager.newSession();
      }
    });
    await journal.persistInitialUser();
    emitReplayGroup(session);

    await expect(journal.barrier("rebound group")).rejects.toThrow(
      "caller-owned transcript changed",
    );
    bridge.detach();
    expect(transcriptMessages(manager.getEntries())).toEqual([]);
  });

  it("keeps the complete prefix when a tool-result serialization fails", async () => {
    installJournalMessageWriteHook((input: unknown) => {
      const message = (input as { message: AgentMessage }).message;
      return message.role === "toolResult"
        ? { message: { ...message, details: { nonSerializable: 1n } } }
        : undefined;
    });
    const { manager, journal, session, bridge } = await memoryFixture();
    const abort = vi.spyOn(session, "abort");
    await journal.persistInitialUser();
    emitReplayGroup(session);

    await expect(journal.barrier("invalid group")).rejects.toThrow("BigInt");
    bridge.detach();
    expect(transcriptMessages(manager.getEntries()).map((row) => row.message.role)).toEqual([
      "user",
    ]);
    expect(abort).toHaveBeenCalledOnce();
  });
});

it.each([
  ["saved chat", "assistant"],
  ["saved chat", "toolResult"],
  ["memory", "assistant"],
  ["memory", "toolResult"],
] as const)(
  "saves no part of a tool group in %s when a hook changes the %s role",
  async (store, role) => {
    installJournalMessageWriteHook((input: unknown) => {
      const { message } = input as { message: AgentMessage };
      return message.role === role
        ? { message: { role: "user", content: "replaced", timestamp: 1 } }
        : undefined;
    });
    const memory = store === "memory" ? await memoryFixture() : undefined;
    const { journal, session, bridge, target } = memory ?? (await createFixture());
    const abort = vi.spyOn(session, "abort");
    await journal.persistInitialUser();
    emitReplayGroup(session);
    await journal.barrier("changed role");
    expect(abort).not.toHaveBeenCalled();
    bridge.detach();
    const rows = transcriptMessages(
      memory ? memory.manager.getEntries() : await readSessionTranscriptEvents(target),
    );
    expect(rows.map((row) => row.message)).toMatchObject([
      { role: "user", content: "inspect both files" },
    ]);
    expect(journal.snapshot().replayInvalid).toBe(true);
  },
);

it("keeps saved rows that a hook changed when the turn is tried again", async () => {
  installJournalMessageWriteHook((input: unknown) => {
    const { message } = input as { message: AgentMessage };
    return message.role === "user"
      ? { message: { ...message, content: "filtered question" } }
      : message.role === "toolResult"
        ? { message: { ...message, content: [{ type: "text", text: "filtered result" }] } }
        : undefined;
  });
  const first = await createFixture();
  await first.journal.persistInitialUser();
  emitReplayGroup(first.session);
  await first.journal.barrier("first try");
  first.bridge.detach();
  const saved = transcriptMessages(await readSessionTranscriptEvents(first.target));
  expect(saved.map((row) => row.message)).toMatchObject([
    { role: "user", content: "filtered question" },
    { role: "assistant" },
    { role: "toolResult", content: [{ type: "text", text: "filtered result" }] },
  ]);

  const second = createJournalSession(first.attempt);
  await second.journal.persistInitialUser();
  emitReplayGroup(second.session);
  await second.journal.barrier("second try");
  second.bridge.detach();

  expect(transcriptMessages(await readSessionTranscriptEvents(first.target))).toEqual(saved);
  expect(second.journal.snapshot().messagesSnapshot).toEqual(saved.map((row) => row.message));
});

it("keeps a turn saved by an earlier release when it is tried again", async () => {
  const source = await createFixture();
  await source.journal.persistInitialUser();
  emitReplayGroup(source.session);
  await source.journal.barrier("source turn");
  source.bridge.detach();
  const rows = transcriptMessages(await readSessionTranscriptEvents(source.target));

  const upgraded = await createFixture();
  await appendSessionTranscriptMessagesByIdentity({
    ...upgraded.target,
    messages: rows.map(({ id, message }) => ({
      eventId: id,
      message: { ...message, __openclaw: undefined },
    })),
  });
  const saved = transcriptMessages(await readSessionTranscriptEvents(upgraded.target));
  expect(saved.map((row) => row.message.role)).toEqual(["user", "assistant", "toolResult"]);

  await upgraded.journal.persistInitialUser();
  emitReplayGroup(upgraded.session);
  await upgraded.journal.barrier("retry after the upgrade");
  upgraded.bridge.detach();
  expect(transcriptMessages(await readSessionTranscriptEvents(upgraded.target))).toEqual(saved);
});
