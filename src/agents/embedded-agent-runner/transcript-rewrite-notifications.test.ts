import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessage,
  loadTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  onInternalSessionTranscriptUpdate,
  onSessionTranscriptUpdate,
  type InternalSessionTranscriptUpdate,
  type SessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAgentAssistantMessage as assistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { repairRejectedThinkingReplayInSessionManager as repairThinking } from "./thinking-replay-repair.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    cleanup();
  }),
);

const context = new AsyncLocalStorage<string>();
function observe(scope?: Parameters<typeof loadTranscriptEventsSync>[0]) {
  const internal: Array<{
    update: InternalSessionTranscriptUpdate;
    context: string | undefined;
    committedEvents: ReturnType<typeof loadTranscriptEventsSync> | undefined;
  }> = [];
  const external: Array<{ update: SessionTranscriptUpdate; context: string | undefined }> = [];
  const stopInternal = onInternalSessionTranscriptUpdate((update) => {
    internal.push({
      update,
      context: context.getStore(),
      committedEvents: scope ? loadTranscriptEventsSync(scope) : undefined,
    });
  });
  const stopPublic = onSessionTranscriptUpdate((update) =>
    external.push({ update, context: context.getStore() }),
  );
  return {
    internal,
    external,
    [Symbol.dispose]() {
      stopInternal();
      stopPublic();
    },
  };
}
describe("committed transcript rewrite notifications", () => {
  it("publishes the SQLite manager owner exactly once after thinking repair", async () => {
    const scope = {
      agentId: "main",
      sessionId: "notification-owner",
      sessionKey: "agent:main:notification-owner",
      storePath: join(tempDirs.make("openclaw-rewrite-notification-"), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "synthetic question", timestamp: 1 },
    });
    const assistant = assistantMessage({
      content: [
        { type: "thinking", thinking: "stale reasoning", thinkingSignature: "rejected" },
        { type: "text", text: "visible answer" },
      ],
    });
    await appendTranscriptMessage(scope, { message: assistant });
    const manager = SessionManager.open(scope);
    const before = loadTranscriptEventsSync(scope);
    using observed = observe(scope);
    const { internal, external } = observed;
    const caller = {
      sessionFile: "sqlite:other:old-session:/synthetic/old-store.json",
      sessionId: "old-session",
      sessionKey: "agent:other:old-session",
      agentId: "other",
    };
    const repair = async () =>
      (await repairThinking({ sessionManager: manager, ...caller })).repaired;
    await context.run("caller-context", async () => {
      expect(await withSessionManagerWrite(manager, repair)).toBe(true);
      expect(context.getStore()).toBe("caller-context");
    });
    const { storePath: _storePath, ...publicTarget } = scope;
    expect(internal).toEqual([
      {
        update: { sessionFile: caller.sessionFile, target: scope, ...publicTarget },
        context: "caller-context",
        committedEvents: loadTranscriptEventsSync(scope),
      },
    ]);
    expect(internal[0]?.committedEvents?.length).toBeGreaterThan(before.length);
    await vi.waitFor(() => expect(external).toHaveLength(1));
    expect(external).toEqual([
      { update: { target: publicTarget, ...publicTarget }, context: "caller-context" },
    ]);
    const messages = SessionManager.open(scope).buildSessionContext().messages;
    expect(messages.at(-1)).toMatchObject({
      content: [{ type: "text", text: "visible answer" }],
    });
    expect(await withSessionManagerWrite(manager, repair)).toBe(false);
    expect(internal).toHaveLength(1);
    expect(external).toHaveLength(1);
  });

  it("retains file-only notifications without a manager target", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage(assistantMessage({ content: [{ type: "thinking", thinking: "stale" }] }));
    const legacy = {
      sessionFile: "/synthetic/legacy.jsonl",
      sessionKey: "agent:main:legacy",
      agentId: "main",
    };
    using observed = observe();
    await expect(repairThinking({ sessionManager: manager, ...legacy })).resolves.toMatchObject({
      repaired: true,
    });
    expect(observed.internal.map(({ update }) => update)).toEqual([legacy]);
    expect(observed.external).toHaveLength(0);
  });
});
