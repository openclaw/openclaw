import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { keepSqliteWorkersWarm } from "../../../../test/setup-removed-databases.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readActiveTranscriptEntryAnchor } from "../../../config/sessions/session-accessor.sqlite-transcript-admitted-read.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../../config/sessions/session-message-rewrite.js";
import { commitBackgroundResultToSession } from "../../../sessions/background-session-result.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { createBackgroundResultPlacement } from "../../sessions/background-result-placement.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { stripSessionsYieldArtifacts } from "./attempt-sessions-yield.js";
import { normalizeCompactionRecoveryTranscriptTail } from "./attempt-transcript-helpers.js";
import { canContinueFromMessage } from "./compaction-timeout.js";

type Caller = "recovery" | "yield";
keepSqliteWorkersWarm();

const callers = ["recovery", "yield"] as const;
const window = { maxBytes: 64_000, maxEvents: 20 };
const user = { role: "user" as const, content: "Continue the task", timestamp: 1 };

function failedReply(caller: Caller, timestamp = 2) {
  return makeAgentAssistantMessage({
    content: [],
    stopReason: caller === "yield" ? "aborted" : "error",
    errorMessage: "stopped",
    timestamp,
  });
}

async function withChat(
  run: (chat: Awaited<ReturnType<typeof openChat>>) => Promise<void>,
  writer?: { expectedWriterRunId: string; expectedLifecycleRevision: string },
) {
  await withOpenClawTestState({ label: "late-result" }, async (state) => {
    const chat = await openChat(state.agentDir(), state.workspaceDir, writer);
    try {
      await run(chat);
    } finally {
      chat.release();
    }
  });
}

async function openChat(
  agentDir: string,
  cwd: string,
  writer?: { expectedWriterRunId: string; expectedLifecycleRevision: string },
) {
  const target = {
    agentId: "main",
    sessionId: "late-result",
    sessionKey: "agent:main:late-result",
    storePath: path.join(agentDir, "openclaw-agent.sqlite"),
    ...writer,
  };
  await upsertSessionEntryCore(target, {
    sessionId: target.sessionId,
    updatedAt: 1,
    ...(writer
      ? {
          activeWriterRunId: writer.expectedWriterRunId,
          lifecycleRevision: writer.expectedLifecycleRevision,
        }
      : {}),
  });
  const work = await beginSessionEffect({
    scope: target.storePath,
    identities: [target.sessionKey, target.sessionId],
    agentId: target.agentId,
    assertAllowed: () => {},
  });
  return {
    target,
    release: () => work.release(),
    reopen: () => SessionManager.openAsync(target, cwd),
    open: async (limits?: { maxBytes: number; maxEvents: number }) =>
      guardSessionManager(await SessionManager.openAsync(target, cwd, limits), {
        agentId: target.agentId,
        sessionKey: target.sessionKey,
      }),
    resultArrives: async (text = "Sub-agent finding") => {
      const committed = await commitBackgroundResultToSession({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        text,
        idempotencyKey: "sub-agent-result",
        provenance: { kind: "subagent-completion" },
        config: { session: { store: target.storePath } },
      });
      expect(committed).toEqual({ ok: true });
    },
    editUserMessage: async (entryId: string, message: typeof user) => {
      const anchor = readActiveTranscriptEntryAnchor({ ...target, entryId });
      const edited =
        anchor &&
        (await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
          ...message,
          __openclaw: { steerTargetRunId: "steered-run" },
        })));
      expect(edited?.generation).toBe(anchor?.generation);
    },
    stored: async () =>
      (await loadTranscriptEvents(target))
        .filter(isRecord)
        .flatMap((event) => (isRecord(event.message) ? [event.message] : [])),
  };
}

type Chat = Awaited<ReturnType<typeof openChat>>;
type Manager = Awaited<ReturnType<Chat["open"]>>;

function startCleanup(
  caller: Caller,
  sessionManager: Manager,
  messages: (typeof user | ReturnType<typeof failedReply>)[],
) {
  const activeSession = {
    messages,
    agent: { state: { messages: [...messages] } },
    sessionManager,
  };
  const done: Promise<unknown> =
    caller === "recovery"
      ? normalizeCompactionRecoveryTranscriptTail({ activeSession, sessionManager })
      : stripSessionsYieldArtifacts(activeSession);
  return { activeSession, done };
}

const readView = (manager: Manager) => ({
  entries: structuredClone(manager.getEntries()),
  leafId: manager.getLeafId(),
  messages: structuredClone(manager.buildSessionContext().messages),
});

it.each(
  callers.flatMap((caller) =>
    (["none", "before", "after", "after metadata following", "right after"] as const).flatMap(
      (arrival) => [false, true].map((bounded) => ({ caller, arrival, bounded })),
    ),
  ),
)(
  "keeps a sub-agent result that lands $arrival the failed reply when $caller trims (bounded=$bounded)",
  async ({ caller, arrival, bounded }) => {
    await withChat(
      async (chat) => {
        const sessionManager = await chat.open(bounded ? window : undefined);
        const failed = failedReply(caller);
        await sessionManager.appendMessageAsync(user);
        if (arrival === "before") {
          await chat.resultArrives();
        }
        await sessionManager.appendMessageAsync(failed);
        if (arrival === "after metadata following") {
          await sessionManager.appendCustomEntryAsync("test-usage", { value: 1 });
        }
        if (arrival === "after" || arrival === "after metadata following") {
          await chat.resultArrives();
          await sessionManager.appendCustomEntryAsync("test-metadata", { value: 1 });
        }
        if (arrival === "right after") {
          await chat.resultArrives();
        }
        const results = async () =>
          (await chat.stored()).filter((message) => message.model === "automation-result");
        const replies = async () =>
          (await chat.stored()).filter((message) => message.errorMessage === "stopped");
        const expectedResults = arrival === "none" ? 0 : 1;
        expect(await results()).toHaveLength(expectedResults);
        for (const message of await results()) {
          expect(message.openclawModelPlacement).toBe("pending");
        }
        expect(await replies()).toHaveLength(1);

        const { activeSession, done } = startCleanup(caller, sessionManager, [user, failed]);
        const failure = await done.then(
          () => undefined,
          (error: unknown) => String(error),
        );

        expect({
          failure,
          results: (await results()).length,
          failedReplies: (await replies()).length,
        }).toEqual({ failure: undefined, results: expectedResults, failedReplies: 0 });
        expect(canContinueFromMessage(activeSession.agent.state.messages.at(-1))).toBe(true);

        const reopened = await chat.reopen();
        expect(reopened.getLeafId()).toBe(sessionManager.getLeafId());
        const placement = createBackgroundResultPlacement(reopened);
        try {
          expect((await placement.beforeRequest()) ?? []).toHaveLength(expectedResults);
          expect(await placement.beforeRequest()).toBeUndefined();
        } finally {
          placement.dispose();
        }
        const context = JSON.stringify((await chat.reopen()).buildSessionContext().messages);
        expect(context.split("Sub-agent finding")).toHaveLength(expectedResults + 1);
      },
      { expectedWriterRunId: "running-turn", expectedLifecycleRevision: "revision" },
    );
  },
);

it.each(
  callers.flatMap((caller) =>
    (["user message", "metadata edit", "command notice", "reset"] as const).flatMap((change) =>
      [false, true].map((bounded) => ({ caller, change, bounded })),
    ),
  ),
)(
  "refuses the $caller trim when a $change comes with the late result (bounded=$bounded)",
  async ({ caller, change, bounded }) => {
    await withChat(async (chat) => {
      const sessionManager = await chat.open(bounded ? window : undefined);
      const failed = failedReply(caller);
      const userId = await sessionManager.appendMessageAsync(user);
      await sessionManager.appendMessageAsync(failed);
      await chat.resultArrives();
      if (change === "metadata edit") {
        await chat.editUserMessage(userId!, user);
      } else {
        const other = await chat.reopen();
        if (change === "user message") {
          await other.appendMessageAsync({ role: "user", content: "New request", timestamp: 3 });
        } else if (change === "command notice") {
          await other.appendCustomMessageEntryAsync("command-exit", "exit 0", false);
        } else {
          await other.appendResetBoundaryAsync("reset");
        }
      }
      const before = await loadTranscriptEvents(chat.target);
      const view = readView(sessionManager);
      await expect(startCleanup(caller, sessionManager, [user, failed]).done).rejects.toThrow(
        "transcript changed while preparing suffix removal",
      );
      expect(await loadTranscriptEvents(chat.target)).toEqual(before);
      expect(readView(sessionManager)).toEqual(view);
    });
  },
);

it.each(callers)(
  "refuses the %s trim when the late result displaces an edited message",
  async (caller) => {
    await withChat(async (chat) => {
      const sessionManager = await chat.open(window);
      const long = { ...user, content: "x".repeat(50_000) };
      const failed = failedReply(caller);
      const userId = await sessionManager.appendMessageAsync(long);
      await sessionManager.appendMessageAsync(failed);
      await chat.editUserMessage(userId!, long);
      await chat.resultArrives("y".repeat(20_000));
      const loaded = (await chat.open(window)).getEntries();
      expect(loaded.map((entry) => entry.id)).not.toContain(userId);

      const before = await loadTranscriptEvents(chat.target);
      const view = readView(sessionManager);
      await expect(startCleanup(caller, sessionManager, [long, failed]).done).rejects.toThrow(
        "transcript changed while preparing suffix removal",
      );
      expect(await loadTranscriptEvents(chat.target)).toEqual(before);
      expect(JSON.stringify(before)).toContain("steered-run");
      expect(readView(sessionManager)).toEqual(view);
    });
  },
);

it.each(callers)(
  "completes the %s trim when an edit was the last change before loading",
  async (caller) => {
    await withChat(async (chat) => {
      const userId = await (await chat.reopen()).appendMessageAsync(user);
      await chat.editUserMessage(userId!, user);
      const sessionManager = await chat.open(window);
      const failed = failedReply(caller);
      await sessionManager.appendMessageAsync(failed);
      await chat.resultArrives();
      await startCleanup(caller, sessionManager, [user, failed]).done;
      const stored = await chat.stored();
      expect(stored.map(({ role, model }) => ({ role, model }))).toEqual([
        { role: "user", model: undefined },
        { role: "assistant", model: "automation-result" },
      ]);
      expect(JSON.stringify(stored)).toContain("steered-run");
    });
  },
);

it("keeps an edit stored when the clock runs behind the chat", async () => {
  await withChat(async (chat) => {
    await (await chat.reopen()).appendMessageAsync({ ...user, content: "Earlier" });
    const { db } = openOpenClawAgentDatabase({
      agentId: chat.target.agentId,
      path: chat.target.storePath,
    });
    db.prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?").run(
      Date.now() + 60_000,
      chat.target.sessionId,
    );
    const sessionManager = await chat.open(window);
    const failed = failedReply("recovery");
    const userId = await sessionManager.appendMessageAsync(user);
    await sessionManager.appendMessageAsync(failed);
    await chat.editUserMessage(userId!, user);
    await chat.resultArrives();
    const before = (await loadTranscriptEvents(chat.target)).filter(isRecord);
    const kept = before.flatMap(({ message }) =>
      isRecord(message) && message.errorMessage !== "stopped" ? [message] : [],
    );
    expect(kept).toHaveLength(3);
    expect(JSON.stringify(kept[1])).toContain("steered-run");

    await startCleanup("recovery", sessionManager, [user, failed]).done;
    expect(await chat.stored()).toEqual(kept);

    await sessionManager.appendMessageAsync(failed);
    await startCleanup("recovery", sessionManager, [user, failed]).done;
    expect(await chat.stored()).toEqual(kept);
    const reopened = (await chat.reopen()).getEntry(userId!);
    expect(JSON.stringify(reopened)).toContain("steered-run");
  });
});

it("changes nothing when an older failed reply outside the window blocks the trim", async () => {
  await withChat(async (chat) => {
    const seed = await chat.reopen();
    const failed = failedReply("recovery", 3);
    await seed.appendMessageAsync(user);
    await seed.appendMessageAsync(failedReply("recovery"));
    await seed.appendMessageAsync(failed);
    const sessionManager = await chat.open({ maxBytes: 64_000, maxEvents: 1 });
    await chat.resultArrives();

    const before = await loadTranscriptEvents(chat.target);
    const view = readView(sessionManager);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(startCleanup("recovery", sessionManager, [failed]).done).rejects.toThrow(
        "cannot cross the hydrated removal window",
      );
      expect(await loadTranscriptEvents(chat.target)).toEqual(before);
      expect(readView(sessionManager)).toEqual(view);
    }

    await startCleanup("recovery", await chat.open(window), [user, failed]).done;
    expect((await chat.stored()).map(({ role, model }) => ({ role, model }))).toEqual([
      { role: "user", model: undefined },
      { role: "assistant", model: "automation-result" },
    ]);
  });
});
