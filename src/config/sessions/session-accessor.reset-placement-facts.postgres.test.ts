import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as transcriptReads from "./session-accessor.sqlite-read.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

// Reset planning reads placement facts from the active-facts owner on PostgreSQL too.
describe.skipIf(!mixedAgentConnection)("PostgreSQL reset after a placed background result", () => {
  useMixedAgentPair("postgres", "postgres");

  it.each([
    ["idle", 0, "ask", 1],
    ["daily", 0, "ask", 1],
    ["daily", 6, "later-2", 0],
  ] as const)("keeps the tail in a %s reset %i later", (reason, later, kept, fullReads) => {
    const options = { agentId: "main", env: process.env };
    const sessionId = `placed-${reason}-${later}`;
    const scope = { ...options, sessionKey: `agent:main:${sessionId}`, sessionId };
    const database = admit(() => openOpenClawAgentDatabase(options));
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 2, 0, 0, seconds)).toISOString();
    const assistant = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.4",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: "stop",
      timestamp: 2,
    });
    const id = (name: string) => `${sessionId}-${name}`;
    const events = [
      {
        type: "message",
        id: id("ask"),
        parentId: null,
        timestamp: at(1),
        message: { role: "user", content: "start the report", timestamp: 1 },
      },
      {
        type: "message",
        id: id("started"),
        parentId: id("ask"),
        timestamp: at(2),
        message: assistant("started"),
      },
      {
        type: "message",
        id: id("result"),
        parentId: id("started"),
        timestamp: at(3),
        message: {
          ...assistant("report ready"),
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        },
      },
      {
        type: "custom",
        id: id("marker"),
        parentId: id("result"),
        timestamp: at(4),
        customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
        data: { afterEntryId: id("started"), resultEntryIds: [id("result")] },
      },
      {
        type: "message",
        id: id("thanks"),
        parentId: id("marker"),
        timestamp: at(5),
        message: { role: "user", content: "thanks", timestamp: 5 },
      },
      ...Array.from({ length: later }, (_, index) => ({
        type: "message",
        id: id(`later-${index + 1}`),
        parentId: id(index === 0 ? "thanks" : `later-${index}`),
        timestamp: at(6 + index),
        message:
          index % 2 === 0
            ? assistant("noted")
            : { role: "user", content: "next", timestamp: 6 + index },
      })),
    ];
    const reads = vi.spyOn(transcriptReads, "loadTranscriptEventsFromDatabase");
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        appendTranscriptEventsInTransaction(writer, scope, events);
        appendSessionResetBoundary(
          writer,
          { ...scope, path: database.path },
          { sessionId, updatedAt: 1 },
          { context: "preserve-tail", reason, cwd: "/tmp" },
        );
      }, options),
    );
    expect(
      reads.mock.calls.filter((call) => call[2]?.projection === "reset-boundary"),
    ).toHaveLength(fullReads);
    reads.mockRestore();

    const boundary = admit(() =>
      transcriptReads.loadTranscriptEventsFromDatabase(database, sessionId),
    ).findLast((event) => (event as { type?: unknown }).type === "reset");
    expect(boundary).toMatchObject({ type: "reset", reason, firstKeptEntryId: id(kept) });
  });
});
