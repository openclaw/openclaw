// Session lists project snooze metadata without changing server-side membership.
import "./session-utils-provider.test-support.js";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions.js";
import { listSessionFixture } from "./session-list.test-support.js";
import {
  closeSessionSqliteDatabasesForTest,
  createModelDefaultsConfig,
} from "./session-utils.test-support.js";

const { resetSessionProviderArtifacts } = await import("./session-utils-provider.test-support.js");

describe("session list snooze projection", () => {
  beforeEach(resetSessionProviderArtifacts);
  afterEach(clearRuntimeConfigSnapshot);
  afterAll(closeSessionSqliteDatabasesForTest);

  test("lists snooze timestamps for a non-pinnable child", async () => {
    const cfg = createModelDefaultsConfig({ primary: "openai/gpt-5.4" });
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:dashboard:child";
    const stamps = { snoozedUntil: 1_800_000_000_000, snoozedAt: 40 };
    const store = {
      [key]: {
        sessionId: "child",
        updatedAt: 10,
        spawnedBy: "agent:main:dashboard:parent",
        pinnedAt: 20,
        ...stamps,
      },
    };
    const result = await listSessionFixture({ cfg, storePath: "", store, opts: {} });
    expect(result.sessions).toMatchObject([{ key, pinned: false, ...stamps }]);
  });

  test.each([
    ["agent:main:dashboard:pinned", { parentSessionKey: "agent:main:main" }],
    [
      "agent:main:dashboard:promoted",
      {
        parentSessionKey: "agent:main:dashboard:parent",
        spawnedBy: "agent:main:dashboard:parent",
        sidebarRoot: true,
      },
    ],
  ] as const)(
    "session lists separate archived rows and sort pinned %s first",
    async (pinnedKey, lineage) => {
      const cfg = createModelDefaultsConfig({ primary: "openai/gpt-5.4" });
      setRuntimeConfigSnapshot(cfg);
      const store: Record<string, SessionEntry> = {
        recent: { sessionId: "recent", updatedAt: 30 },
        [pinnedKey]: {
          sessionId: "pinned",
          updatedAt: 10,
          pinnedAt: 40,
          snoozedUntil: 1_800_000_000_000,
          snoozedAt: 40,
          ...lineage,
        },
        archived: {
          sessionId: "archived",
          updatedAt: 20,
          archivedAt: 50,
          archiveReason: "active-session-cap",
        },
      } satisfies Record<string, SessionEntry>;

      const active = await listSessionFixture({ cfg, storePath: "", store, opts: {} });
      expect(active.sessions.map((session) => session.key)).toEqual([pinnedKey, "recent"]);
      expect(active.sessions[0]).toMatchObject({
        ...lineage,
        pinned: true,
        pinnedAt: 40,
        snoozedUntil: 1_800_000_000_000,
        snoozedAt: 40,
        archived: false,
      });

      const archived = await listSessionFixture({
        cfg,
        storePath: "",
        store,
        opts: { archived: true },
      });
      expect(archived.sessions).toMatchObject([
        {
          key: "archived",
          archived: true,
          archivedAt: 50,
          archiveReason: "active-session-cap",
          pinned: false,
        },
      ]);

      const all = await listSessionFixture({
        cfg,
        storePath: "",
        store,
        opts: { archived: "all" },
      });
      expect(all.sessions.map((session) => session.key)).toEqual([pinnedKey, "recent", "archived"]);
    },
  );
});
