import { afterEach, expect, it, vi } from "vitest";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  scanDoctorSessionEntriesTolerant,
  someDoctorSessionEntryTolerant,
} from "./session-accessor.sqlite-canonical-inventory.js";
import * as sessionStatus from "./session-accessor.sqlite-status.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("skips unowned placeholders and stops reading at the first match", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const insert = (key: string, sessionId: string, entry: object, windowOwner = key) => {
      database.db
        .prepare(
          "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
        )
        .run(key, sessionId, JSON.stringify(entry));
      database.db
        .prepare("UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?")
        .run("sessionId" in entry ? 1 : -1, key);
      if (windowOwner === key) {
        database.db
          .prepare(
            "INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES (?, ?, 'conversation', 1, 1)",
          )
          .run(sessionId, key);
      }
    };
    const valid = (sessionId: string) => ({ sessionId, updatedAt: 1 });
    insert("agent:main:a", "a", valid("a"));
    insert("agent:main:b-owned", "shared", {});
    insert("agent:main:c-owner", "shared", valid("shared"), "agent:main:b-owned");
    insert("agent:main:d-unowned", "d", {});
    insert("agent:main:e-ambiguous", "twice", {});
    insert("agent:main:f-first", "twice", valid("twice"), "agent:main:e-ambiguous");
    insert("agent:main:g-second", "twice", valid("twice"), "agent:main:e-ambiguous");
    const scope = { agentId: "main", env: state.env, storePath: database.path };

    const keys: string[] = [];
    scanDoctorSessionEntriesTolerant(scope, ({ sessionKey }) => keys.push(sessionKey));
    expect(keys).toEqual([
      "agent:main:a",
      "agent:main:b-owned",
      "agent:main:c-owner",
      "agent:main:f-first",
      "agent:main:g-second",
    ]);

    const parse = vi.spyOn(sessionStatus, "parseSessionEntryJson");
    expect(someDoctorSessionEntryTolerant(scope, () => true)).toBe(true);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(someDoctorSessionEntryTolerant(scope, () => false)).toBe(false);
    await closeOpenClawAgentDatabasesAsync();
  });
});
