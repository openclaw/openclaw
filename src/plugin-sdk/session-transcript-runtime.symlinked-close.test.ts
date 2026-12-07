import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { agentDatabaseLifecycle } from "../state/openclaw-agent-db-lifecycle.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../state/openclaw-agent-db-resources.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { upsertSessionEntry } from "./session-store-runtime.js";
import { appendSessionTranscriptMessageByIdentity } from "./session-transcript-runtime.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("closes the writer last when the state dir is reached through a symlink", async () => {
  const state = await createOpenClawTestState({
    prefix: "openclaw-sdk-symlinked-close-",
    applyEnv: false,
  });
  try {
    const linkedStateDir = state.path("linked-state");
    fs.symlinkSync(state.stateDir, linkedStateDir, "dir");
    for (const [key, value] of Object.entries({
      ...state.env,
      OPENCLAW_STATE_DIR: linkedStateDir,
    })) {
      vi.stubEnv(key, value);
    }
    const storePath = path.join(linkedStateDir, "agents", "main", "sessions", "sessions.json");
    const scope = { agentId: "main", sessionId: "s1", sessionKey: "agent:main:main", storePath };
    await upsertSessionEntry({
      sessionKey: scope.sessionKey,
      storePath,
      entry: { sessionId: "s1", updatedAt: 1 },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: { role: "user", content: "hello" },
    });

    const [writer] = [...agentDatabaseLifecycle.databases.values()];
    expect(writer?.path.startsWith(linkedStateDir)).toBe(true);
    const canonicalPath = fs.realpathSync.native(writer!.path);
    expect(canonicalPath).not.toBe(writer!.path);
    expect(fs.existsSync(`${canonicalPath}-wal`)).toBe(true);

    const order: string[] = [];
    const closeWriter = writer!.db.close.bind(writer!.db);
    vi.spyOn(writer!.db, "close").mockImplementation(() => {
      order.push("writer");
      closeWriter();
    });
    // A read-only reader registered under the canonical spelling, whose native close runs late.
    const { DatabaseSync } = requireNodeSqlite();
    const reader = new DatabaseSync(canonicalPath, { readOnly: true });
    expect(reader.prepare("SELECT count(*) AS n FROM sqlite_master").get()).toBeDefined();
    const unregister = registerOpenClawAgentDatabaseAsyncResource({
      agentId: "main",
      path: canonicalPath,
      revoke: () => {},
      close: async () => {
        await sleep(300);
        order.push("reader");
        reader.close();
      },
    });
    try {
      await closeOpenClawAgentDatabasesAsync();
    } finally {
      unregister();
      if (reader.isOpen) {
        reader.close();
      }
    }

    // A writer that is not the last connection leaves its sidecars behind.
    expect(["-wal", "-shm"].filter((suffix) => fs.existsSync(`${canonicalPath}${suffix}`))).toEqual(
      [],
    );
    expect(order).toEqual(["reader", "writer"]);
  } finally {
    await state.cleanup();
  }
});
