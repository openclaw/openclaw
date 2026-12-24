import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  readClaim,
  seedClaim,
} from "../config/sessions/legacy-main-session-migration.test-support.js";
import { runSessionStartupMigration } from "../config/sessions/startup-migration-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  listExistingAgentDatabaseTargets,
  listFormerDirectoryDatabaseTargets,
} from "../infra/session-sqlite-migration-readers.js";
import type { SqlConnection } from "../infra/sql-connection.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { retireDoctorA2uiWidgets } from "./doctor-a2ui-widgets.js";
import { migrateHeartbeatOutcomes } from "./doctor-heartbeat-outcome-migration.js";
import { sessionSqlFixture } from "./doctor-session-sqlite.sql.test-support.js";
import { noteSessionTranscriptLabelHealth } from "./doctor-session-transcript-labels.js";
import { noteSessionTranscriptHealth } from "./doctor-session-transcripts.js";
import { repairTelegramGeneralTopicConversations } from "./doctor-telegram-general-topic-conversations.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));

const key = "agent:scribe:dashboard:work";
const cfg = { agents: { entries: { scribe: {} } } };

type Bait = {
  key?: string;
  formerKey?: string;
  content?: string;
  entry?: Partial<SessionEntry>;
  sql?: (sql: ReturnType<typeof sessionSqlFixture>) => void;
};

const baits: Record<string, Bait> = {
  "an unprefixed session key": { key: "legacy-main-conflict-1" },
  "a session key of the removed main agent": { key: "agent:main:chat" },
  "a reserved incognito session key": {
    key: "agent:scribe:dashboard:incognito-current",
    formerKey: "agent:scribe:dashboard:incognito-former",
  },
  "an untitled session": { entry: { displayName: undefined } },
  "a dashboard chat without a type": {
    entry: { createdVia: "operator", parentSessionKey: "agent:scribe:main" },
  },
  "embedded ACP metadata": {
    entry: {
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: "retained",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    },
  },
  "an invalid row with a running window": {
    sql: (sql) => {
      sql`UPDATE session_nodes SET entry_json = '{}', entry_valid = -1 WHERE session_key = ${key}`.run();
      sql`UPDATE session_windows SET status = 'running', updated_at = 1 WHERE session_key = ${key}`.run();
    },
  },
  "a pending heartbeat outcome": {
    sql: (sql) =>
      sql`INSERT INTO heartbeat_outcomes (session_key, run_session_key, outcome, summary, occurred_at, updated_at)
        VALUES (${key}, ${key}, 'progress', 'Retained', 1, 1)`.run(),
  },
  "a legacy Telegram topic": {
    sql: (sql) =>
      sql`INSERT INTO conversations
        (conversation_id, channel, account_id, kind, peer_id, delivery_target, thread_id, created_at, updated_at)
        VALUES ('legacy', 'telegram', 'default', 'group', '-1001:topic:1', 'telegram:-1001:topic:1', '1', 1, 1)`.run(),
  },
  "a legacy transcript label": {
    content: "Chat history since last reply (untrusted, for context):\nretained",
  },
  "a retired widget": {
    sql: (sql) => {
      sql`INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision)
        VALUES (${key}, 'main', 'Main', 0, 'user', 0)`.run();
      sql`INSERT INTO board_widgets
        (session_key, name, tab_id, content_kind, descriptor_json, sha256, revision, size_w, size_h, position, manifest, created_by, created_at, updated_at)
        VALUES (${key}, 'legacy', 'main', 'plugin', '{"pluginKind":"canvas:a2ui"}', 'hash', 1, 1, 1, 0, '{}', 'user', 1, 1)`.run();
    },
  },
};

function readRows(db: SqlConnection) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => String(name))
    .filter((name) => /^(session|board|heartbeat|transcript|conversation)/u.test(name));
  return Object.fromEntries(
    tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  );
}

async function repairEverything(state: OpenClawTestState) {
  setRuntimeConfigSnapshot(cfg);
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: () => {},
  });
  try {
    await maintenance.run(async () => {
      await retireDoctorA2uiWidgets({ cfg, env: state.env });
    });
  } finally {
    await maintenance.close();
  }
  await noteSessionTranscriptHealth({ cfg, env: state.env, shouldRepair: true });
  await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: true });
  await repairTelegramGeneralTopicConversations({ cfg, env: state.env });
  await migrateHeartbeatOutcomes(cfg, state.env);
}

describe("Doctor with a database under a former agent directory", () => {
  it.each(Object.entries(baits))("repairs %s only in the current one", async (_name, bait) => {
    await withOpenClawTestState(
      { layout: "state-only", label: "doctor-former-directory" },
      async (state) => {
        const open = (directory: string) =>
          openOpenClawAgentDatabase({
            agentId: "scribe",
            env: state.env,
            path: path.join(state.agentDir(directory), "openclaw-agent.sqlite"),
          });
        const readBoth = () => ({
          current: readRows(open("scribe").db),
          former: readRows(open("former").db),
        });
        for (const directory of ["scribe", "former"]) {
          const database = open(directory);
          seedClaim({
            databaseAgentId: "scribe",
            databasePath: database.path,
            key: (directory === "former" && bait.formerKey) || (bait.key ?? key),
            entry: { sessionId: "retained", updatedAt: 1, displayName: "Retained", ...bait.entry },
            events: [
              {
                type: "message",
                id: "event-1",
                message: { role: "user", content: bait.content ?? "Plan the retained work" },
              },
            ],
          });
          bait.sql?.(sessionSqlFixture(database.db));
        }
        const before = readBoth();
        await closeOpenClawAgentDatabasesAsync();

        await repairEverything(state);

        const after = readBoth();
        expect(after.former).toEqual(before.former);
        expect(after.current).not.toEqual(before.current);
      },
    );
  });

  it("keeps a session whose agent name now leads to another agent's database", async () => {
    await withOpenClawTestState({ layout: "state-only" }, async (state) => {
      const claims = [
        ["scribe", "agent:former:chat"],
        ["scribe", key],
        ["former", key],
      ].map(([directory, sessionKey]) => ({
        databaseAgentId: "scribe",
        databasePath: path.join(state.agentDir(directory!), "openclaw-agent.sqlite"),
        key: sessionKey!,
      }));
      for (const claim of claims) {
        seedClaim({
          ...claim,
          entry: { sessionId: claim.key, updatedAt: 1, displayName: "Retained" },
        });
      }
      const log = { info: vi.fn(), warn: vi.fn() };
      const before = claims.map(readClaim);
      await closeOpenClawAgentDatabasesAsync();

      await repairEverything(state);

      expect(claims.map(readClaim)).toEqual(before);
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining("agent:former:chat"),
        "Doctor warnings",
      );
      await closeOpenClawAgentDatabasesAsync();
      await expect(
        runSessionStartupMigration({ cfg, env: state.env, log }),
      ).resolves.toBeUndefined();
      expect(log.warn).not.toHaveBeenCalled();
    });
  });

  it.each([
    { name: "a verified owner", current: ["scribe"], former: ["scribe"] },
    { name: "conflicting owners", other: true, current: ["former", "scribe"], former: [] },
    { name: "a configured store", configured: true, current: ["scribe"], former: [] },
  ])("lists it separately only with $name", async ({ other, configured, current, former }) => {
    await withOpenClawTestState({ layout: "state-only" }, async (state) => {
      const databasePath = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
      for (const pathname of [
        path.join(state.agentDir("scribe"), "openclaw-agent.sqlite"),
        databasePath,
      ]) {
        seedClaim({ databaseAgentId: "scribe", databasePath: pathname, key });
      }
      await closeOpenClawAgentDatabasesAsync();
      if (other) {
        registerOpenClawAgentDatabase({ agentId: "other", env: state.env, path: databasePath });
      }
      const config = { ...cfg, ...(configured ? { session: { store: databasePath } } : {}) };
      const ids = (targets: { agentId: string }[]) =>
        targets.map(({ agentId }) => agentId).toSorted();

      const currentTargets = listExistingAgentDatabaseTargets(config, state.env);
      expect([...new Set(ids(currentTargets))]).toEqual(current);
      expect(currentTargets.some((target) => target.sqlitePath === databasePath)).toBe(
        former.length === 0,
      );
      expect(ids(listFormerDirectoryDatabaseTargets(config, state.env))).toEqual(former);
    });
  });
});
