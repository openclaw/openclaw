import path from "node:path";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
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
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import { SessionManager } from "./session-manager.js";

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
