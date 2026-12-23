import { afterEach, expect, it, vi } from "vitest";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readSqliteDatabaseScopedWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { expectRpcResult } from "./rpc-response.test-support.js";
import { sessionCompactHandlers } from "./sessions-compact.js";

afterEach(() => vi.restoreAllMocks());

const cfg = { agents: { entries: { main: {} } } };

async function seedSession(state: OpenClawTestState, sessionId: string) {
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:dashboard:${sessionId}`,
    sessionId,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
  for (const content of ["First question", "Second question", "Third question"]) {
    await appendTranscriptMessage(scope, {
      cwd: state.workspaceDir,
      message: { role: "user", content, timestamp: 1 },
    });
  }
  return scope;
}

function readJournal(sessionKey: string) {
  return openOpenClawAgentDatabase({ agentId: "main" })
    .db.prepare(`SELECT kind, status FROM session_transition_journal WHERE session_key = ?`)
    .all(sessionKey);
}

it("compacts a session without invalidating another session", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await state.writeConfig(cfg);
    const compacted = await seedSession(state, "journal-compacted");
    const unrelated = await seedSession(state, "journal-unrelated");
    const { path } = openOpenClawAgentDatabase({ agentId: "main" });
    const token = (key: string) => readSqliteDatabaseScopedWriteTokenForPath(path, [key]);
    const before = token(compacted.sessionKey);
    const unrelatedBefore = token(unrelated.sessionKey);
    expect(unrelatedBefore).toBeTypeOf("string");

    const respond = vi.fn();
    await sessionCompactHandlers["sessions.compact"]!({
      req: { type: "req", id: "compact", method: "sessions.compact" },
      params: { key: compacted.sessionKey, maxLines: 2 },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
    });

    expectRpcResult(respond, expect.objectContaining({ compacted: true, kept: 2 }));
    expect(readJournal(compacted.sessionKey)).toEqual([
      { kind: "compaction", status: "committed" },
    ]);
    expect(token(compacted.sessionKey)).not.toBe(before);
    expect(token(unrelated.sessionKey)).toBe(unrelatedBefore);
  }));
