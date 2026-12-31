import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { replaceSessionEntryInDatabase } from "../../src/config/sessions/session-accessor.sqlite-entry-mutation.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../../src/config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../src/state/openclaw-agent-db.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import { requireNativeSqliteDatabase } from "../../src/test-utils/native-sqlite.js";
import { applyTranscriptPlanStatistics } from "../../test/helpers/transcript-plan-stats.ts";

export async function seedArtifactTranscript(env: NodeJS.ProcessEnv, count: number) {
  const sessionKey = "agent:main:artifact-turn";
  const sessionId = randomUUID();
  const target = { agentId: "main", sessionId, sessionKey, env };
  const timestamp = "2026-01-01T00:00:00.000Z";
  // Keep the provider input fixed while varying the visible file history.
  const content = "Synthetic context ".repeat(18);
  const entries = Array.from({ length: count }, (_, i) => {
    const link = { id: `event-${i}`, parentId: i ? `event-${i - 1}` : null, timestamp };
    const showFile = i < 2;
    const role = i === 1 ? "assistant" : "user";
    const blocks = showFile
      ? [
          {
            type: "file",
            title: i === 0 ? "input.txt" : "reply.txt",
            data: "aGVsbG8=",
            mimeType: "text/plain",
          },
        ]
      : content;
    return {
      ...link,
      type: "message",
      message: {
        role,
        timestamp: Date.parse(timestamp) + i,
        content: blocks,
        excludeFromContext: true,
      },
    };
  });
  await withEnvAsync(env, async () => {
    try {
      runOpenClawAgentWriteTransaction((database) => {
        replaceSessionEntryInDatabase(database, sessionKey, { sessionId, updatedAt: Date.now() });
        replaceSqliteTranscriptEventsInTransaction(
          database,
          target,
          [
            { type: "session", id: sessionId, version: 3, timestamp, cwd: "/synthetic" },
            ...entries,
          ],
          { rebuildProjectionSynchronously: true, scheduleProjectionReconcile: false },
        );
        applyTranscriptPlanStatistics(requireNativeSqliteDatabase(database.db), "team");
      }, target);
    } finally {
      await closeOpenClawAgentDatabasesAsync(env.OPENCLAW_STATE_DIR);
    }
  });

  const initial = new Map<boolean, unknown>();
  return {
    sessionKey,
    attachment(turn: number) {
      return {
        type: "file",
        fileName: `note-${turn}.txt`,
        mimeType: "text/plain",
        origin: "file",
        content: Buffer.from(`Synthetic attachment ${turn}.`).toString("base64"),
      };
    },
    async list(
      rpc: (method: string, params: unknown) => Promise<unknown>,
      turn: number,
      list: "cold" | "same" | "files" | "assistant",
    ) {
      const assistant = list === "assistant";
      const start = performance.timeOrigin + performance.now();
      const payload = await rpc("artifacts.list", {
        agentId: "main",
        sessionKey,
        ...(assistant ? { messageRole: "assistant" } : {}),
      });
      const end = performance.timeOrigin + performance.now();
      assert(isRecord(payload) && Array.isArray(payload.artifacts));
      const titles = payload.artifacts.map((item: unknown) => {
        assert(
          isRecord(item) && typeof item.title === "string" && !("data" in item) && !("url" in item),
        );
        return item.title;
      });
      assert.deepEqual(
        titles.toSorted((a, b) => a.localeCompare(b)),
        assistant ? ["reply.txt"] : ["input.txt", "reply.txt"],
      );
      if (initial.has(assistant)) {
        assert.deepEqual(payload.artifacts, initial.get(assistant));
      } else {
        initial.set(assistant, payload.artifacts);
      }
      if (assistant) {
        assert.equal(payload.attachments, undefined);
      } else {
        const { attachments } = payload;
        assert(isRecord(attachments) && Array.isArray(attachments.messages));
        assert.equal(attachments.messages.length, turn);
        for (const [index, message] of attachments.messages.entries()) {
          assert.partialDeepStrictEqual(message, {
            role: "user",
            __openclaw: {
              media: [
                { fileName: `note-${index + 1}.txt`, contentType: "text/plain", origin: "file" },
              ],
            },
          });
        }
      }
      return { turn, list, start, end, elapsedMs: end - start };
    },
  };
}
