import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { runWithSqliteDatabaseAdmissionTurn } from "../../infra/sqlite-database-admission-turn.js";
import { hasSqliteDatabaseSchemaAdmissionForPath } from "../../infra/sqlite-database-admission.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { invalidateOpenClawAgentDatabaseValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { upsertSessionEntryCore } from "./session-accessor.js";
import { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";
import * as workerReaders from "./session-transcript-worker-readers.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { CURRENT_SESSION_VERSION } from "./version.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    cleanup();
  }),
);

it("names the owner that revoked a receipt between capture and dispatch", async () => {
  setRuntimeConfigSnapshot({});
  const target = {
    agentId: "main",
    sessionId: "race",
    sessionKey: "agent:main:race",
    storePath: path.join(dirs.make("openclaw-receipt-race-"), "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId: "race", updatedAt: 1 });
  const scope = {
    agentId: "main",
    databaseAgentId: "main",
    sessionKey: target.sessionKey,
    storePath: target.storePath,
  };
  const read = (
    prepareRead?: Parameters<typeof withSessionHistoryWorkerDatabase>[0]["prepareRead"],
  ) =>
    withSessionHistoryWorkerDatabase(
      { agentId: "main", path: target.storePath, prepareRead },
      (owner) => owner.readEntryPresence(scope),
    );
  await expect(read()).resolves.toBe(true);
  await expect(
    read((captured) => {
      expect(captured).toBeDefined();
      invalidateOpenClawAgentDatabaseValidation(
        target.storePath,
        "a lease release without a confirmed close",
      );
    }),
  ).rejects.toThrow(
    "Session reader validation does not match its current physical owner: the receipt was revoked by a lease release without a confirmed close",
  );
});

it("checks access to another chat while a read of the same known database is still open", async () => {
  await withTranscriptDatabase("long", async ({ state, database, scope }) => {
    const cfg = {};
    setRuntimeConfigSnapshot(cfg);
    const other = "agent:main:other";
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await upsertSessionEntryCore(
      { ...scope, sessionKey: other },
      { sessionId: "other", updatedAt: 2 },
    );
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: CURRENT_SESSION_VERSION },
      messageEvent("root", null, { role: "user", content: "start" }),
    ]);
    expect(hasSqliteDatabaseSchemaAdmissionForPath(database.path)).toBe(true);
    const opened = createDeferred();
    const release = createDeferred();
    const createReaders = workerReaders.createSessionHistoryWorkerReaders;
    const readers = vi
      .spyOn(workerReaders, "createSessionHistoryWorkerReaders")
      .mockImplementation((run) =>
        createReaders((prepare, bytes, receive, signal, onRequest, options) =>
          run(
            prepare,
            bytes,
            receive,
            signal,
            // The worker sends a chunk from its open snapshot and waits for this answer.
            onRequest &&
              (async (chunk, chunkSignal) => {
                opened.resolve();
                await release.promise;
                return (await onRequest(chunk, chunkSignal)) ?? { input: null, timeoutMs: 60_000 };
              }),
            options,
          ),
        ),
      );
    const longRead = withSessionHistoryWorkerDatabase(
      {
        agentId: "main",
        path: database.path,
        env: state.env,
        readIdentity: readDatabasePathIdentitySync(database.path),
      },
      (owner) =>
        owner.readTranscript({
          target: scope,
          resolvedScope: resolveSqliteTranscriptReadScope(scope),
        }),
    );
    try {
      const ended = longRead.then(() => "ended");
      expect(await Promise.race([opened.promise.then(() => "held"), ended])).toBe("held");
      // Turns are handed out in order: a free path answers before a later, unrelated one.
      const unrelated = `${database.path}.unrelated`;
      fs.writeFileSync(unrelated, "");
      const turn = (file: string) =>
        runWithSqliteDatabaseAdmissionTurn([file], async () => file, [], undefined, {
          readIdentities: new Map([[file, readDatabasePathIdentitySync(file)]]),
        });
      const first = await Promise.race([turn(database.path), turn(unrelated)]);
      expect(first, "access check still waiting for the open read").toBe(database.path);
      const access = await prepareSessionMutationFacts({ cfg, sessionKey: other, agentId: "main" });
      const found = access.readCurrent(cfg).target.entry.sessionId;
      access.release();
      expect(found).toBe("other");
    } finally {
      release.resolve();
      readers.mockRestore();
      await longRead;
    }
  });
});
