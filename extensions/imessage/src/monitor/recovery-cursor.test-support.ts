import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { getIMessageRuntime } from "../runtime.js";
import {
  importIMessageLegacyPluginStateForTest,
  installIMessageStateRuntimeForTest,
} from "../test-support/runtime.js";
import {
  advanceIMessageRecoveryCursor as advanceCursor,
  loadIMessageRecoveryCursor as loadCursor,
  resolveIMessageRecoveryCursorDbIdentity,
} from "./recovery-cursor.js";

const DB = "local:/db-a";
const DB_B = "local:/db-b";

function writeLegacyCatchupCursor(accountId: string, lastSeenRowid: number): void {
  const store = getIMessageRuntime().state.openSyncKeyedStore<{
    lastSeenMs: number;
    lastSeenRowid: number;
  }>({ namespace: "imessage.catchup-cursors", maxEntries: 256 });
  const key = createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 32);
  store.register(key, { lastSeenMs: Date.now(), lastSeenRowid });
}

function recoveryCursorStore() {
  return getIMessageRuntime().state.openSyncKeyedStore<{ lastRowid: number }>({
    namespace: "imessage.recovery-cursor",
    maxEntries: 64,
  });
}

function writeLegacyRecoveryCursor(accountId: string, lastRowid: number): void {
  recoveryCursorStore().register(accountId, { lastRowid });
}

function writeNulKeyedRecoveryCursor(accountId: string, dbIdentity: string, lastRowid: number) {
  importIMessageLegacyPluginStateForTest(
    { namespace: "imessage.recovery-cursor", maxEntries: 64 },
    [{ key: `${accountId}\u0000${dbIdentity}`, value: { lastRowid }, createdAt: Date.now() }],
  );
}

describe("iMessage recovery cursor", () => {
  beforeEach(() => {
    installIMessageStateRuntimeForTest();
  });

  it.each(
    [
      { name: "ASCII", dbPath: "/fixtures/messages/chat.db", long: false },
      { name: "Unicode", dbPath: "/fixtures/消息 archive/chat.db", long: false },
      {
        name: "long",
        dbPath: `/${Array.from({ length: 12 }, () => "segment".repeat(7)).join("/")}/chat.db`,
        long: true,
      },
    ].flatMap(({ name, dbPath, long }) =>
      [false, true].flatMap((remote) =>
        (long ? [false] : [false, true]).map((legacy) => ({
          name: `${name} ${remote ? "remote" : "local"} ${legacy ? "legacy" : "fresh"}`,
          dbPath,
          long,
          legacy,
          remoteHost: remote ? "bridge.example.test" : undefined,
        })),
      ),
    ),
  )(
    "isolates portable cursor histories for $name",
    async ({ dbPath, long, legacy, remoteHost }) => {
      const dbA = resolveIMessageRecoveryCursorDbIdentity({ dbPath, remoteHost });
      const dbB = resolveIMessageRecoveryCursorDbIdentity({
        dbPath: `${dbPath}.other`,
        remoteHost,
      });
      expect(Buffer.byteLength(dbA) > 512).toBe(long);
      if (legacy) {
        writeNulKeyedRecoveryCursor("work", dbA, 37);
      }
      expect(await loadCursor("work", dbB)).toBeNull();
      expect(await loadCursor("home", dbA)).toBeNull();
      expect(await loadCursor("work", dbA)).toBe(legacy ? 37 : null);
      if (legacy) {
        expect(await loadCursor("work", dbA)).toBe(37);
      }

      await advanceCursor("work", dbA, 60);
      await advanceCursor("work", dbB, 11);
      await advanceCursor("home", dbA, 23);
      expect(await loadCursor("work", dbA)).toBe(60);
      expect(await loadCursor("work", dbB)).toBe(11);
      expect(await loadCursor("home", dbA)).toBe(23);
      expect(await loadCursor("home", dbB)).toBeNull();

      const entries = recoveryCursorStore().entries();
      expect(entries).toHaveLength(3);
      expect(entries.map((entry) => entry.value.lastRowid).toSorted((a, b) => a - b)).toEqual([
        11, 23, 60,
      ]);
      for (const { key } of entries) {
        expect(key.length).toBeGreaterThan(0);
        expect(key).not.toContain("\0");
        expect(Buffer.byteLength(key)).toBeLessThanOrEqual(512);
      }
      if (legacy) {
        expect(recoveryCursorStore().lookup(`work\0${dbA}`)).toBeUndefined();
      }
    },
  );

  it("adopts a pre-database-scoping cursor once for the active database (#99638)", async () => {
    writeLegacyRecoveryCursor("default", 12396);
    expect(await loadCursor("default", DB)).toBe(12396);
    expect(await loadCursor("default", DB_B)).toBeNull();
    expect(await loadCursor("default", DB)).toBe(12396);
  });

  it.each([5, 0])(
    "rewinds a replaced database to watermark %i and resumes",
    async (watermarkRowid) => {
      await advanceCursor("default", DB, 9000);
      expect(await loadCursor("default", DB, { watermarkRowid })).toBe(watermarkRowid);
      expect(await loadCursor("default", DB)).toBe(watermarkRowid);
      await advanceCursor("default", DB, watermarkRowid + 1);
      expect(await loadCursor("default", DB)).toBe(watermarkRowid + 1);
    },
  );

  it("keeps a cursor at or below the database watermark", async () => {
    await advanceCursor("default", DB, 4990);
    expect(await loadCursor("default", DB, { watermarkRowid: 5000 })).toBe(4990);
    expect(await loadCursor("default", DB, { watermarkRowid: 4990 })).toBe(4990);
    expect(await loadCursor("default", DB, { watermarkRowid: null })).toBe(4990);
  });

  it("rewinds a migrated legacy catchup cursor above the database watermark", async () => {
    writeLegacyCatchupCursor("default", 9000);
    expect(await loadCursor("default", DB, { watermarkRowid: 5 })).toBe(5);
    expect(await loadCursor("default", DB)).toBe(5);
  });

  it("ignores non-finite rowids", async () => {
    await advanceCursor("default", DB, Number.NaN);
    expect(await loadCursor("default", DB)).toBeNull();
  });

  it("seeds from the retired catchup cursor once on upgrade, then consumes it", async () => {
    writeLegacyCatchupCursor("default", 4321);
    expect(await loadCursor("default", DB)).toBe(4321);
    expect(await loadCursor("default", DB)).toBe(4321);
  });

  it("prefers an existing recovery cursor over the legacy catchup cursor", async () => {
    await advanceCursor("default", DB, 9000);
    writeLegacyCatchupCursor("default", 10);
    expect(await loadCursor("default", DB)).toBe(9000);
  });

  it("unifies the implicit default with explicit spellings of the same chat.db (#99638)", () => {
    const home = (process.env.HOME || os.homedir()).trim();
    const defaultIdentity = `local:${path.resolve(path.join(home, "Library", "Messages", "chat.db"))}`;

    for (const params of [
      { cliPath: "imsg" },
      { cliPath: "/opt/homebrew/bin/imsg" },
      { dbPath: path.join(home, "Library/Messages/chat.db") },
      { dbPath: "~/Library/Messages/chat.db" },
    ]) {
      expect(resolveIMessageRecoveryCursorDbIdentity(params)).toBe(defaultIdentity);
    }
  });

  it("keeps distinct databases, wrappers, and remotes on separate identities", () => {
    const params = [
      { cliPath: "imsg" },
      { dbPath: "/Users/other/chat.db" },
      { cliPath: "/usr/local/bin/imsg-a.sh" },
      { cliPath: "/usr/local/bin/imsg-b.sh" },
      { remoteHost: "bot@host", dbPath: "/Users/b/chat.db" },
    ] as const;
    const identities = params.map(resolveIMessageRecoveryCursorDbIdentity);
    expect(new Set(identities).size).toBe(5);
    expect(identities[1]).toBe(resolveIMessageRecoveryCursorDbIdentity(params[1]));
  });
});
