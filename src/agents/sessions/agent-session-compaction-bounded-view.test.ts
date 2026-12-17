import assert from "node:assert/strict";
import path from "node:path";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../usage.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import { sessionScope, withSessionState } from "./session-manager-fixtures.test-support.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
      closeOpenClawAgentDatabasesForTest(dir);
    }
    cleanup();
  }),
);

async function seedSession(sessionId: string, withCheckpoint: boolean) {
  const dir = tempDirs.make("openclaw-bounded-compaction-");
  const scope = sessionScope(path.join(dir, "sessions.json"), sessionId);
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  const writer = await SessionManager.openAsync(scope, dir);
  let timestamp = 1;
  const turn = async (text: string) => {
    const userId = await writer.appendMessageAsync(makeUserMessage(text, timestamp++));
    await writer.appendMessageAsync(
      createAssistant(testModel, [{ type: "text", text: `done: ${text}` }]),
    );
    return userId!;
  };
  for (let index = 0; index < 6; index++) {
    await turn(`early turn ${index} ${"history ".repeat(40)}`);
  }
  if (withCheckpoint) {
    const keptId = await turn("kept after the earlier checkpoint");
    await writer.appendCompactionAsync("EARLIER-CHECKPOINT-MARKER", keptId, 9_000);
  }
  for (let index = 0; index < 6; index++) {
    await turn(`late turn ${index} ${"recent ".repeat(40)}`);
  }
  return { dir, scope };
}

async function compactBoundedView(sessionId: string, withCheckpoint: boolean) {
  const { dir, scope } = await seedSession(sessionId, withCheckpoint);
  const sessionManager = await SessionManager.openAsync(scope, dir, {
    maxBytes: 64 * 1024,
    maxEvents: 8,
  });
  const requests: string[] = [];
  streamMocks.streamSimple.mockImplementation((activeModel: Model, context) => {
    requests.push(JSON.stringify(context.messages));
    return createAssistantResultStream(
      createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
    );
  });
  const { session } = await createTestSession({
    sessionManager,
    settingsManager: createAutoCompactionSettings(),
  });
  await session.compact();
  const branch = sessionManager.getBranch();
  const compaction = branch.findLast((entry) => entry.type === "compaction");
  if (compaction?.type !== "compaction") {
    throw new Error("Expected a committed compaction");
  }
  return { branch, compaction, requests };
}

it("summarizes a bounded view on top of the earlier checkpoint it still holds", async () => {
  const { branch, compaction, requests } = await compactBoundedView("bounded-with-boundary", true);

  expect(requests.some((request) => request.includes("EARLIER-CHECKPOINT-MARKER"))).toBe(true);
  expect(branch.some((entry) => entry.id === compaction.firstKeptEntryId)).toBe(true);
  expect(compaction.details).not.toHaveProperty("qualityDegraded");
});

it("marks a checkpoint degraded when the bounded view dropped history without a boundary", async () => {
  const { branch, compaction } = await compactBoundedView("bounded-without-boundary", false);

  expect(branch.some((entry) => entry.id === compaction.firstKeptEntryId)).toBe(true);
  expect(compaction.details).toMatchObject({ qualityDegraded: true });
});

it("keeps the previous persisted checkpoint when both manual cold replies fail", async () => {
  const { dir, scope } = await seedSession("manual-cold-replies-failed", true);
  const sessionManager = await SessionManager.openAsync(scope, dir, { compaction: true });
  const entriesBefore = structuredClone(sessionManager.getEntries());
  streamMocks.streamSimple
    .mockImplementationOnce((model: Model) =>
      createAssistantResultStream({
        ...createAssistant(model, [], "error"),
        errorMessage: "provider unavailable",
      }),
    )
    .mockImplementation((model: Model) =>
      createAssistantResultStream(createAssistant(model, checkpointText(), "length")),
    );
  const { session } = await createTestSession({
    sessionManager,
    settingsManager: createAutoCompactionSettings(),
  });

  try {
    await expect(session.compact()).rejects.toThrow(
      "cold summary: the reply ended with error: provider unavailable; second cold summary: the reply ended with length",
    );
    expect(streamMocks.streamSimple).toHaveBeenCalledTimes(2);
  } finally {
    session.dispose();
  }

  await waitForSessionTranscriptProjection(scope);
  const reopened = await SessionManager.openAsync(scope, dir, { compaction: true });
  const entries = reopened.getEntries();
  const added = entries.slice(entriesBefore.length);
  expect(entries.slice(0, entriesBefore.length)).toEqual(entriesBefore);
  expect(added.filter((entry) => entry.type === "compaction")).toEqual([]);
  expect(
    added.filter(
      (entry) => entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE,
    ),
  ).toHaveLength(2);
  expect(reopened.getBranch().findLast((entry) => entry.type === "compaction")).toMatchObject({
    summary: "EARLIER-CHECKPOINT-MARKER",
  });
});

it.each(["missing", "off-branch", "valid"] as const)(
  "validates a %s manual compaction hook boundary before persisting it",
  (boundary) =>
    withSessionState(`manual-boundary-${boundary}`, async ({ scope, state }) => {
      const manager = await SessionManager.openAsync(scope, state.root, { compaction: true });
      const oldId = await manager.appendMessageAsync(makeUserMessage("old question", 1));
      const answerId = await manager.appendMessageAsync({
        ...createAssistant(testModel, "old answer"),
        timestamp: 2,
      });
      const otherId = await manager.appendMessageAsync(makeUserMessage("other branch", 3));
      assert.ok(answerId);
      await manager.branchAsync(answerId);
      const recentId = await manager.appendMessageAsync(makeUserMessage("recent question", 4));
      assert.ok(otherId && recentId);
      const chosen =
        boundary === "missing"
          ? "missing-boundary-id"
          : boundary === "off-branch"
            ? otherId
            : recentId;
      const { session } = await createTestSession({
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: false, reserveTokens: 64, keepRecentTokens: 1 },
          retry: { enabled: false },
        }),
        extension(api) {
          api.on("session_before_compact", async (event) => ({
            compaction: {
              summary: "synthetic summary",
              firstKeptEntryId: chosen,
              tokensBefore: event.preparation.tokensBefore,
            },
          }));
        },
      });
      const before = manager.buildSessionContext().messages;
      const branchBefore = manager.getBranch().map((entry) => entry.id);
      expect(branchBefore).toContain(oldId);
      expect(branchBefore).not.toContain(otherId);
      try {
        if (boundary === "valid") {
          await expect(session.compact()).resolves.toBeDefined();
          expect(manager.buildSessionContext().messages).toContainEqual(
            makeUserMessage("recent question", 4),
          );
        } else {
          await expect(session.compact()).rejects.toThrow(
            "Compaction must retain an entry on the current session branch.",
          );
          expect(manager.getBranch().map((entry) => entry.id)).toEqual(branchBefore);
          expect(manager.buildSessionContext().messages).toEqual(before);
        }
      } finally {
        session.dispose();
      }
      await waitForSessionTranscriptProjection(scope);
      const reopened = await SessionManager.openAsync(scope, state.root, { compaction: true });
      if (boundary === "valid") {
        expect(reopened.buildSessionContext().messages).toContainEqual(
          makeUserMessage("recent question", 4),
        );
      } else {
        expect(reopened.getBranch().map((entry) => entry.id)).toEqual(branchBefore);
        expect(reopened.buildSessionContext().messages).toEqual(before);
      }
    }),
);
