import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import {
  readSessionTranscriptVisibleMessageDelta,
  type SessionTranscriptTargetParams,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterAll, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import * as transcriptAnchors from "../../config/sessions/session-transcript-anchor-read.js";
import type { ContextEngineSessionTarget } from "../../context-engine/types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { installContextEngineLoopHook } from "../embedded-agent-runner/tool-result-context-guard.js";
import { makeGuardableAgent } from "../embedded-agent-runner/tool-result-context-guard.test-support.js";
import { bootstrapHarnessContextEngine } from "./context-engine-lifecycle.js";
import { createContextEngine as createEngine } from "./context-engine-lifecycle.test-support.js";
import {
  appendTurnMessage,
  createTurnTarget,
  finalizeTurn,
} from "./context-engine-turn.test-support.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-context-terminal-");

function requireTranscriptTarget(params: {
  sessionId: string;
  sessionKey?: string;
  sessionTarget?: ContextEngineSessionTarget;
}): SessionTranscriptTargetParams {
  const sessionId = params.sessionTarget?.sessionId ?? params.sessionId;
  const sessionKey = params.sessionTarget?.sessionKey ?? params.sessionKey;
  if (!sessionKey) {
    throw new Error("context engine transcript reads require a session key");
  }
  return { ...params.sessionTarget, sessionId, sessionKey };
}

function readMessageContent(message: AgentMessage): unknown {
  return "content" in message ? message.content : undefined;
}

describe("context engine transcript cursor contract", () => {
  it("records a reconstructed terminal anchor despite an intervening transcript append", async () => {
    const target = createTurnTarget(
      path.join(sessionDirs.make(), "sessions.json"),
      "terminal-append",
    );
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const user = await appendTurnMessage(target, "user", "request", 1_000);
    const terminal = await appendTurnMessage(target, "assistant", "reply", 2_000, user!.messageId);
    const readAnchor = transcriptAnchors.readActiveTranscriptEntryAnchorAsync;
    using read = vi
      .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
      .mockImplementation(async (...args) => {
        const anchor = await readAnchor(...args);
        // Append after the snapshot is read, before finalization consumes its terminal anchor.
        await appendTurnMessage(target, "assistant", "later reply", 3_000);
        return anchor;
      });
    const record = vi.fn();

    await finalizeTurn({
      contextEngine: createEngine(),
      sessionIdUsed: target.sessionId,
      sessionKey: target.sessionKey,
      sessionFile: target.storePath,
      turnCandidate: {
        admission: { ...user!.anchor!, logicalTurnId: "turn", role: "user" },
        terminalEntryId: terminal!.messageId,
        record,
      },
    });
    expect(read).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        boundary: expect.objectContaining({ terminal: terminal!.anchor }),
      }),
    );
  });

  async function checkRetryCursor(requested: boolean) {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const target = {
      ...createTurnTarget(storePath, "context-engine-cursor"),
      sessionEntry: { sessionId: "context-engine-cursor", updatedAt: 10 },
    };
    const projectedMessages: AgentMessage[] = [];
    let visibleOnRetry: unknown[] | undefined;
    let cursor: string | undefined;
    let resetCount = 0;

    const consumeVisibleTranscript = async (params: {
      sessionId: string;
      sessionKey?: string;
      sessionTarget?: ContextEngineSessionTarget;
    }) => {
      const readTarget = requireTranscriptTarget(params);
      for (;;) {
        const result = await readSessionTranscriptVisibleMessageDelta({
          ...readTarget,
          ...(cursor ? { cursor } : {}),
          maxBytes: 10_000,
          maxMessages: 1,
        });
        if (result.kind === "missing" || result.kind === "unavailable") {
          return;
        }
        if (result.kind === "reset") {
          projectedMessages.length = 0;
          cursor = result.cursor;
          resetCount += 1;
          continue;
        }
        projectedMessages.push(...result.entries.map((entry) => entry.message));
        cursor = result.cursor;
        if (!result.hasMore) {
          return;
        }
      }
    };
    const engine = createEngine({
      info: {
        id: "cursor-proof",
        name: "Cursor proof",
        ownsCompaction: true,
        activeTurnProjection: "tool-results",
        transcriptSemantics: { currentTurnFence: "before-current-turn-entry-v1" },
      },
      bootstrap: async (params) => {
        await consumeVisibleTranscript(params);
        return { bootstrapped: true, importedMessages: projectedMessages.length };
      },
      assemble: async ({ messages }) => {
        await consumeVisibleTranscript({ sessionId: target.sessionId, sessionTarget: target });
        visibleOnRetry = projectedMessages.map(readMessageContent);
        return { messages, estimatedTokens: 0 };
      },
      afterTurn: consumeVisibleTranscript,
    });
    const skipMaintenance: NonNullable<
      Parameters<typeof bootstrapHarnessContextEngine>[0]["runMaintenance"]
    > = async () => undefined;
    const lifecycle = {
      contextEngine: engine,
      sessionKey: target.sessionKey,
      sessionTarget: target,
      sessionFile: "sqlite://context-engine-cursor",
      runMaintenance: skipMaintenance,
      warn: () => {},
    };
    const finish = (promptError = false) =>
      finalizeTurn({
        ...lifecycle,
        promptError,
        sessionIdUsed: target.sessionId,
      });

    try {
      setRuntimeConfigSnapshot({ session: { store: storePath } });
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 10 });
      const first = await appendTurnMessage(target, "user", "first", 1_000);
      await appendTurnMessage(target, "assistant", "second", 2_000, first?.messageId);
      const recorder = createUserTurnTranscriptRecorder({
        message: {
          role: "user",
          content: "third",
          timestamp: 3_000,
          idempotencyKey: "third:user",
        },
        target,
        updateMode: "none",
      });
      const admitted = await recorder.persistApproved();
      if (!admitted) {
        throw new Error("expected admitted user message with transcript admission");
      }
      const admission = admitted.admission;

      await bootstrapHarnessContextEngine({
        ...lifecycle,
        hadSessionFile: true,
        sessionId: target.sessionId,
        transcriptReadFence: admission,
      });
      expect(projectedMessages.map(readMessageContent)).toEqual(["first", "second"]);

      await appendTurnMessage(target, "assistant", "fourth", 4_000, admitted.messageId);
      const agent = makeGuardableAgent();
      installContextEngineLoopHook({
        ...lifecycle,
        agent,
        sessionId: target.sessionId,
        modelId: "test",
        deferredTurn: { prompt: "third", availableTools: new Set() },
        userTurnTranscriptRecorder: recorder,
        afterEngineCompaction: requested ? true : undefined,
        getPrePromptMessageCount: () => (requested ? 1 : 0),
      });
      await agent.transformContext?.([admitted.message], new AbortController().signal);
      const history = ["first", "second", "third", "fourth"];
      expect(visibleOnRetry).toEqual(requested ? ["first", "second"] : history);
      await finish();
      expect(projectedMessages.map(readMessageContent)).toEqual(history);

      await appendTurnMessage(target, "user", "failed turn", 5_000);
      await finish(true);
      expect(projectedMessages.map(readMessageContent)).toEqual(history);

      await replaceTranscriptEvents(target, [
        {
          type: "message",
          id: "replacement",
          parentId: null,
          timestamp: "1970-01-01T00:00:06.000Z",
          message: { role: "user", content: "replacement" },
        },
      ]);
      await finish();
      expect(resetCount).toBe(1);
      expect(projectedMessages.map(readMessageContent)).toEqual(["replacement"]);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  }
  it.each([true, false])("fences the SDK cursor only on an engine retry (%s)", checkRetryCursor);
});
