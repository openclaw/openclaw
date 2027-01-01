import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { withWorkerPreload } from "../../../test/helpers/runtime-preload.js";
import { readSessionArchiveText } from "../../../test/helpers/session-archive.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { initSessionState } from "../../auto-reply/reply/session.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  applySessionEntryLifecycleMutation,
  createSessionEntryWithTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "./session-accessor.js";
import { withoutHostSql } from "./session-accessor.observation.test-support.js";
import * as archiveWorker from "./session-accessor.sqlite-archive.js";
import { readTranscriptStorageRows } from "./session-accessor.sqlite-read.js";
import {
  getSessionKysely,
  resolveSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { useTempSessionsFixture } from "./test-helpers.js";
import { timedMessageEvent } from "./transcript-message.test-support.js";

const fixture = useTempSessionsFixture("openclaw-fresh-upsert-archive-");
const archivedSessionId = "unrelated-archived-session";
const archivedSessionKey = "agent:main:unrelated-archive";
const archivedEvent = { type: "session", id: archivedSessionId, content: "retain exact bytes" };
const freshEntry = { sessionId: "fresh-session", updatedAt: 1_800_000_000_000 };
const freshScope = () => ({
  sessionKey: "agent:main:fresh-session",
  storePath: fixture.storePath(),
});

it("skips empty archive recovery during warning-mode upserts", async () => {
  await replaceSessionEntry(freshScope(), freshEntry);
  const probe = vi.spyOn(archiveWorker, "readPendingSqliteTranscriptArchivesInWorker");
  using _ = { [Symbol.dispose]: () => probe.mockRestore() };
  for (let turn = 0; turn < 3; turn += 1) {
    await applySessionEntryLifecycleMutation({
      storePath: fixture.storePath(),
      skipMaintenance: false,
      maintenanceOverride: { mode: "warn" },
      upserts: [
        { sessionKey: freshScope().sessionKey, entry: { ...freshEntry, label: `turn-${turn}` } },
      ],
    });
  }
  expect(loadSessionEntry(freshScope())?.label).toBe("turn-2");
  expect(probe).not.toHaveBeenCalled();
});

function readArchive() {
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(freshScope())));
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_transcript_archives")
      .selectAll()
      .where("session_id", "=", archivedSessionId),
  );
  return expectDefined(row, "expected the unrelated canonical archive");
}

const removeArchived = (onLifecycleCommitted?: () => void) =>
  applySessionEntryLifecycleMutation({
    storePath: fixture.storePath(),
    removals: [{ sessionKey: archivedSessionKey, archiveRemovedTranscript: true }],
    skipMaintenance: true,
    onLifecycleCommitted,
  });

async function seedArchive() {
  const scope = {
    sessionId: archivedSessionId,
    sessionKey: archivedSessionKey,
    storePath: fixture.storePath(),
  };
  await replaceSessionEntry(scope, {
    sessionId: archivedSessionId,
    updatedAt: freshEntry.updatedAt,
  });
  await replaceTranscriptEvents(scope, [archivedEvent]);
  return scope;
}

async function failUnrelatedArchiveExport() {
  const scope = await seedArchive();
  await expect(
    removeArchived(() => {
      fs.writeFileSync(path.join(fixture.sessionsDir(), readArchive().archive_name), "collision");
    }),
  ).rejects.toThrow("transcript archive file export(s) remain pending in SQLite");
  expect(loadSessionEntry(scope)).toBeUndefined();
  expect(readArchive()).toMatchObject({
    published_at: null,
    last_publish_error: expect.stringContaining("collision"),
  });
  return path.join(fixture.sessionsDir(), readArchive().archive_name);
}

const denyArchiveLink = `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { workerData } from "node:worker_threads";
const { archiveDirectory, gate } = workerData.denyArchiveLink;
const state = new Int32Array(gate);
const link = fs.linkSync;
fs.linkSync = (source, target) => {
  if (path.dirname(target) === archiveDirectory && source.startsWith(target + ".") &&
      source.endsWith(".tmp") && Atomics.load(state, 0) > 0) {
    Atomics.add(state, 0, 1);
    throw Object.assign(new Error("archive link refused"), { code: "EACCES" });
  }
  return link(source, target);
};
syncBuiltinESMExports();
`;

it("acknowledges a worker export after link refusal and accepts the next inbound turn", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const archiveDirectory = fixture.sessionsDir();
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const createWorker = workerCpu.createCpuTrackedWorker;
    const spawn = vi
      .spyOn(workerCpu, "createCpuTrackedWorker")
      .mockImplementation((url, options, requestClass) => {
        const data = options?.workerData;
        if (
          data?.type !== "sqlite-transcript-archive-v2" ||
          data.operation !== "archive-session" ||
          data.env?.OPENCLAW_STATE_DIR !== state.stateDir
        ) {
          return createWorker(url, options, requestClass);
        }
        return createWorker(
          url,
          withWorkerPreload(options, denyArchiveLink, {
            denyArchiveLink: { archiveDirectory, gate: gate.buffer },
          }),
          requestClass,
        );
      });
    try {
      const scope = await seedArchive();
      await removeArchived(() => {
        Atomics.store(gate, 0, 1);
      });
      expect(Atomics.load(gate, 0)).toBe(2);
      expect(loadSessionEntry(scope)).toBeUndefined();
      const published = readArchive();
      expect(published).toMatchObject({
        publish_attempts: 1,
        published_at: expect.any(Number),
        last_publish_error: null,
      });
      expect(readSessionArchiveText(path.join(archiveDirectory, published.archive_name))).toBe(
        `${JSON.stringify(archivedEvent)}\n`,
      );
      expect(
        fs.readdirSync(archiveDirectory).filter((name) => name.startsWith(published.archive_name)),
      ).toEqual([published.archive_name]);

      const fresh = freshScope();
      const reply = await initSessionState({
        cfg: { session: { store: fresh.storePath } },
        commandAuthorized: true,
        ctx: finalizeInboundContext({ Body: "hello", SessionKey: fresh.sessionKey }),
      });
      expect(reply.isNewSession).toBe(true);
      expect(loadSessionEntry(fresh)?.sessionId).toBe(reply.sessionId);
      expect(readArchive()).toEqual(published);
      expect(Atomics.load(gate, 0)).toBe(2);
    } finally {
      Atomics.store(gate, 0, 0);
      spawn.mockRestore();
    }
  }));

it("starts and continues a session without retrying another session's failed export", async () => {
  const collisionPath = await failUnrelatedArchiveExport();
  const pendingArchive = readArchive();
  const scope = freshScope();
  const entry = { ...freshEntry, updatedAt: Date.now() };
  const owner = {
    actor: { type: "human" as const, id: "profile-owner" },
    assignedBy: { type: "agent" as const, id: "main" },
    assignedAt: 42,
  };

  await expect(
    createSessionEntryWithTranscript(scope, () => ({ ok: true, entry }), {
      resolveOwnerAssignment: () => owner,
    }),
  ).resolves.toEqual({ ok: true, entry, sessionFile: scope.sessionKey });

  expect(loadSessionEntry(scope)).toMatchObject({ ...entry, owner });
  await expect(
    loadTranscriptEvents({ ...scope, sessionId: entry.sessionId }),
  ).resolves.toContainEqual(expect.objectContaining({ type: "session", id: entry.sessionId }));
  expect(readArchive()).toEqual(pendingArchive);
  expect(fs.readFileSync(collisionPath, "utf8")).toBe("collision");

  const reply = await initSessionState({
    cfg: { session: { store: scope.storePath, reset: { mode: "idle", idleMinutes: 60 } } },
    commandAuthorized: true,
    ctx: finalizeInboundContext({ Body: "hello", SessionKey: scope.sessionKey }),
  });
  expect(reply).toMatchObject({ isNewSession: false, sessionId: entry.sessionId });
  const continued = loadSessionEntry(scope);
  expect(continued).toMatchObject({
    sessionId: entry.sessionId,
    lastInteractionAt: expect.any(Number),
    owner,
  });
  expect(readArchive()).toEqual(pendingArchive);
  expect(fs.readFileSync(collisionPath, "utf8")).toBe("collision");

  fs.rmSync(collisionPath);
  await expect(removeArchived()).resolves.toMatchObject({ removedEntries: 0 });
  expect(readArchive()).toMatchObject({
    archive_sha256: pendingArchive.archive_sha256,
    published_at: expect.any(Number),
    last_publish_error: null,
  });
  expect(readSessionArchiveText(collisionPath)).toBe(`${JSON.stringify(archivedEvent)}\n`);
  expect(loadSessionEntry(scope)).toEqual(continued);
});

it.each(["canonical", "alias"] as const)(
  "retries unrelated archive exports after %s adoption commits, retaining history and recoverable errors",
  async (kind) => {
    const scope = {
      sessionId: "adopted-session",
      sessionKey:
        kind === "alias" ? "agent:main:signal:group:adopted" : "agent:main:adopted-session",
      storePath: fixture.storePath(),
    };
    const entry = {
      sessionId: scope.sessionId,
      updatedAt: freshEntry.updatedAt,
      archivedAt: freshEntry.updatedAt - 1,
      archivedBy: { type: "human" as const, id: "archiver" },
      archiveReason: "manual" as const,
    };
    const transcript = [
      { type: "session", id: scope.sessionId, version: 3, cwd: "/workspace" },
      timedMessageEvent("retained-message", null, "2026-07-15T21:23:03.698Z", {
        role: "user",
        content: "Keep adopted history.\r\n  Preserve spacing.",
      }),
    ];
    await replaceSessionEntry(scope, entry);
    await replaceTranscriptEvents(scope, transcript);
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
    const retainedRows = readTranscriptStorageRows(database, scope.sessionId);
    expect(retainedRows).toHaveLength(transcript.length);
    const collisionPath = await failUnrelatedArchiveExport();
    const pendingArchive = readArchive();
    const adoptedEntry = { ...entry, label: "adopted" };
    const target = {
      ...scope,
      sessionKey: kind === "alias" ? "agent:main:signal:group:Adopted" : scope.sessionKey,
    };
    const order: string[] = [];
    const adopt = () =>
      createSessionEntryWithTranscript(
        target,
        ({ existingEntry }) => {
          expect(existingEntry).toMatchObject(entry);
          return { ok: true, entry: { ...existingEntry!, label: adoptedEntry.label } };
        },
        {
          onLifecycleCommitted: () => {
            order.push("committed");
          },
          afterCommitted: async (_entry, source) => {
            source.assertCurrent();
            order.push("registered");
          },
        },
      );
    const committedOrder = ["committed", "registered"];
    for (const attempt of [1, 2]) {
      const recovered = attempt === 2;
      if (recovered) {
        fs.rmSync(collisionPath);
      }
      const stop = onInternalSessionTranscriptUpdate((update) => {
        if (update.sessionFile === collisionPath) {
          order.push("archive-published");
        }
      });
      try {
        await withoutHostSql(async () => {
          if (recovered) {
            await expect(adopt()).resolves.toMatchObject({
              ok: true,
              entry: adoptedEntry,
              sessionFile: target.sessionKey,
            });
          } else {
            await expect(adopt()).rejects.toThrow(
              "transcript archive file export(s) remain pending in SQLite",
            );
          }
        });
      } finally {
        stop();
      }
      expect(order).toEqual(
        recovered ? [...committedOrder, ...committedOrder, "archive-published"] : committedOrder,
      );
      expect(readArchive()).toEqual({
        ...pendingArchive,
        publish_attempts: pendingArchive.publish_attempts + attempt,
        last_publish_attempt_at: expect.any(Number),
        ...(recovered ? { last_publish_error: null, published_at: expect.any(Number) } : {}),
      });
      if (recovered) {
        expect(fs.readFileSync(collisionPath)).toEqual(Buffer.from(pendingArchive.archive_blob));
        expect(readSessionArchiveText(collisionPath)).toBe(`${JSON.stringify(archivedEvent)}\n`);
      } else {
        expect(fs.readFileSync(collisionPath, "utf8")).toBe("collision");
      }
      expect(loadSessionEntry(target)).toMatchObject(adoptedEntry);
      expect(readTranscriptStorageRows(database, scope.sessionId)).toEqual(retainedRows);
    }
  },
);
