import fs from "node:fs/promises";
import { assert, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { chatRef } from "../../sessions/chat-ref.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  updateDeliveryQueueEntryInDatabase,
  upsertDeliveryQueueEntryInDatabase,
} from "../delivery-queue-sqlite.kernel.js";
import type { PostgresSqlConnection } from "../sql-connection.js";
import { runSqliteReadOperationSync } from "../sqlite-schema-facts.js";
import { failPendingDelivery } from "./delivery-queue-ack.js";
import { ackDeliveryInDatabase } from "./delivery-queue-ack.kernel.js";
import { releaseSpoolArtifacts } from "./delivery-queue-media-spool.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import { outboundDeliveryQueueName } from "./delivery-queue-namespaces.js";
import { renewDeliveryPlatformSendLease } from "./delivery-queue-platform-lease.js";
import {
  ackDelivery,
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  enqueueDeliveryOnce,
  failDelivery,
  failDeliveryAfterPlatformSend,
  failDeliveryBeforePlatformSend,
  failChatDeliveries,
  loadPendingDelivery,
  loadUnfinishedDeliveries,
  markDeliveryPlatformOutcomeUnknown,
  markDeliveryPlatformSendDispatched,
  markDeliveryPlatformSendAttemptStarted,
  moveToFailed,
  reserveDeliveryAttempt,
} from "./delivery-queue-storage.js";
import { readOutboundDeliveriesInDatabase } from "./delivery-queue-storage.kernel.js";
import {
  createQueueMedia,
  installDeliveryQueueTmpDirHooks,
  readQueuedEntry,
  readQueueStatus,
} from "./delivery-queue.test-helpers.js";

describe("delivery-queue storage", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  function textDelivery(params: Partial<Parameters<typeof enqueueDelivery>[0]> = {}) {
    return { channel: "directchat", to: "+1555", ...params };
  }
  const enqueueTextDelivery = (params: Partial<Parameters<typeof enqueueDelivery>[0]> = {}) =>
    enqueueDelivery(textDelivery(params), tmpDir());
  const openDb = () =>
    openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir() } });
  const enqueueStable = (id: string, params: Parameters<typeof textDelivery>[0]) =>
    enqueueDeliveryOnce(textDelivery(params), id, tmpDir());
  async function rejectLostClaims(id: string, operations: (() => Promise<unknown>)[]) {
    for (const operation of operations) {
      await expect(operation()).rejects.toThrow(`Delivery platform claim was lost: ${id}`);
    }
  }
  const createMedia = (suffix: string, content: string) =>
    createQueueMedia(tmpDir(), suffix, content);

  it("refreshes empty recovery facts after worker and native writes without publishing rollback", async () => {
    const stateDir = tmpDir();
    const options = { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } };
    const database = openOpenClawStateDatabase(options);
    const read = () => loadUnfinishedDeliveries(stateDir);
    expect(await read()).toEqual([]);
    expect(await read()).toEqual([]);
    const id = await enqueueTextDelivery({ payloads: [{ text: "Queued after an idle poll" }] });
    expect((await read()).map((entry) => entry.id)).toEqual([id]);
    const entry = await loadPendingDelivery(id, stateDir);
    assert(entry, "Expected pending delivery");
    await ackDelivery(id, stateDir);
    expect(await read()).toEqual([]);
    expect(await read()).toEqual([]);
    expect(() =>
      runOpenClawStateWriteTransaction(
        () => {
          upsertDeliveryQueueEntryInDatabase(
            { queueName: OUTBOUND_DELIVERY_QUEUE_NAME, entry },
            database,
          );
          expect(
            runSqliteReadOperationSync(database.db, () =>
              readOutboundDeliveriesInDatabase(database, { mode: "unfinished" }),
            ).map(({ entry: pending }) => pending.id),
          ).toEqual([id]);
          throw new Error("roll back recovery fixture");
        },
        { ...options, database },
      ),
    ).toThrow("roll back recovery fixture");
    expect(await read()).toEqual([]);
    upsertDeliveryQueueEntryInDatabase(
      { queueName: OUTBOUND_DELIVERY_QUEUE_NAME, entry },
      database,
    );
    expect((await read()).map((pending) => pending.id)).toEqual([id]);
  });

  const readStatus = (id: string) => readQueueStatus(tmpDir(), id);
  const completionRetention = {
    idPrefix: "cron-direct-delivery:v1:",
    maxAgeMs: 24 * 60 * 60_000,
    maxEntries: 2_000,
  };
  function failedFence(id: string, timestamp: unknown) {
    return {
      id,
      enqueuedAt: timestamp,
      failedAt: timestamp,
      retryCount: 0,
      completionRetention: "permanent",
      recoveryState: "completed_permanent",
    };
  }

  it("fences stale same-millisecond terminal mutations without releasing newer owner media", async () => {
    const stateDir = tmpDir();
    const id = "cron-direct-delivery:v1:fenced-stale-terminal-media";
    const artifact = await createMedia("000000000090", "newer owner still needs these bytes");
    await enqueueStable(id, {
      payloads: [{ text: "x".repeat(64 * 1024), mediaUrl: artifact, audioAsVoice: true }],
      completionRetention,
    });
    const unclaimedSnapshot = await loadPendingDelivery(id, stateDir);
    assert(unclaimedSnapshot, "test invariant: the unclaimed bounded row must be readable");
    const firstAttemptId = await claimDeliveryPlatformSendAttempt(id, stateDir);
    assert(firstAttemptId, "test invariant: first platform owner must claim the durable row");
    // Unclaimed snapshots cannot settle a subsequently claimed row.
    await rejectLostClaims(id, [
      () => ackDelivery(id, stateDir, { expectedPlatformSendAttemptId: null }),
      () => moveToFailed(id, stateDir, null),
    ]);
    await expect(failPendingDelivery({ id, entry: unclaimedSnapshot }, stateDir)).resolves.toEqual({
      status: "not_pending",
    });
    expect(await fs.readFile(artifact, "utf8")).toBe("newer owner still needs these bytes");
    const routing = { replyToId: null };
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, routing, firstAttemptId);
    const sameStartedAt = (await loadPendingDelivery(id, stateDir))?.platformSendStartedAt;
    assert(typeof sameStartedAt === "number", "Expected attempt start time");
    const secondAttemptId = await claimDeliveryPlatformSendAttempt(
      id,
      stateDir,
      sameStartedAt,
      firstAttemptId,
    );
    assert(secondAttemptId, "test invariant: reconciled replacement must claim the durable row");
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, routing, secondAttemptId);
    const fixtureDatabase = openDb();
    // Preserve a same-millisecond collision across independent worker attempts.
    updateDeliveryQueueEntryInDatabase(
      fixtureDatabase,
      OUTBOUND_DELIVERY_QUEUE_NAME,
      id,
      (entry) => ({ ...entry, platformSendStartedAt: sameStartedAt }),
    );
    await rejectLostClaims(id, [
      () => ackDelivery(id, stateDir, { expectedPlatformSendAttemptId: firstAttemptId }),
      () => failDelivery(id, "stale failure", stateDir, firstAttemptId),
      () => failDeliveryBeforePlatformSend(id, "stale pre-send", stateDir, firstAttemptId),
      () => failDeliveryAfterPlatformSend(id, "stale post-send", stateDir, firstAttemptId),
      () => markDeliveryPlatformOutcomeUnknown(id, stateDir, firstAttemptId),
      () => markDeliveryPlatformSendDispatched(id, stateDir, routing, firstAttemptId),
      () => moveToFailed(id, stateDir, firstAttemptId),
      () => reserveDeliveryAttempt(id, 5, stateDir, firstAttemptId),
    ]);
    expect(await fs.readFile(artifact, "utf8")).toBe("newer owner still needs these bytes");
    const pending = await loadPendingDelivery(id, stateDir);
    assert(pending, "Expected the replacement platform owner to remain pending");
    expect(pending).toMatchObject({
      recoveryState: "send_attempt_started",
      platformSendAttemptId: secondAttemptId,
      platformSendStartedAt: sameStartedAt,
    });
    expect(readStatus(id)).toBe("pending");
    const { db } = fixtureDatabase;
    const retryCount = db.prepare(
      "UPDATE delivery_queue_entries SET retry_count = ? WHERE queue_name = ? AND id = ?",
    );
    retryCount.run(9007199254740992n, OUTBOUND_DELIVERY_QUEUE_NAME, id);
    try {
      const readError = await loadPendingDelivery(id, stateDir).catch((error: unknown) => error);
      assert(readError instanceof Error, "Expected unsafe integer rejection");
      expect(readError).toMatchObject({ code: "ERR_OUT_OF_RANGE" });
      const ackError = await ackDelivery(id, stateDir, {
        expectedPlatformSendAttemptId: secondAttemptId,
      }).catch((error: unknown) => error);
      expect(ackError).toBeInstanceOf(Error);
      expect(ackError).toMatchObject({
        code: "ERR_OUT_OF_RANGE",
        name: readError.name,
        message: readError.message,
      });
      expect(readStatus(id)).toBe("pending");
      expect(await fs.readFile(artifact, "utf8")).toBe("newer owner still needs these bytes");
    } finally {
      retryCount.run(pending.retryCount, OUTBOUND_DELIVERY_QUEUE_NAME, id);
    }
    const entryTextBytes = Buffer.byteLength(JSON.stringify(readQueuedEntry(stateDir, id)));
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(db),
      ["queue"],
      (sql) =>
        /^\s*select\b/i.test(sql) && /\bfrom\s+"?delivery_queue_entries"?\b/i.test(sql)
          ? "queue"
          : null,
    );
    try {
      // Count the native kernel's reads; the public ACK now runs in a separate worker.
      const { spoolPaths } = runOpenClawStateWriteTransaction(
        (database) =>
          ackDeliveryInDatabase(database, id, stateDir, {
            expectedPlatformSendAttemptId: secondAttemptId,
          }),
        { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
      );
      await releaseSpoolArtifacts(spoolPaths, stateDir);
      expect(reads.rowCounts.queue).toBeGreaterThan(0);
      expect(reads.textBytes.queue).toBeGreaterThan(0);
      expect.soft(reads.counts.queue).toBeLessThanOrEqual(3);
      // One full pending row plus the existing compact receipt ownership reads.
      expect.soft(reads.textBytes.queue).toBeLessThan(entryTextBytes + 4096);
    } finally {
      reads.restore();
    }
    expect(readStatus(id)).toBe("completed");
    await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("projects process-local hook metadata out before JSON custody", async () => {
    const entry = {
      sourceIndex: 0,
      status: "suppressed" as const,
      reason: "cancelled_by_message_sending_hook" as const,
    };
    const preparedBatch = { schemaVersion: 1 as const, sourcePayloadCount: 1, entries: [entry] };
    const id = await enqueueTextDelivery({
      preparedBatch: {
        ...preparedBatch,
        entries: [
          {
            ...entry,
            hookEffect: {
              cancelReason: "owned elsewhere",
              metadata: { nonJsonValue: 1n },
            },
          },
        ],
      },
    });
    expect(readQueuedEntry(tmpDir(), id).preparedBatch).toEqual(preparedBatch);
  });

  it("dead-letters only a deleted chat's unsent replies", async () => {
    const stateDir = tmpDir();
    const generation = (sessionKey: string) =>
      chatRef({ agentId: "main", storePath: "/store", sessionKey });
    const enqueueFor = (sessionKey: string) =>
      enqueueTextDelivery({
        payloads: [{ text: sessionKey }],
        sessionGeneration: generation(sessionKey),
      });
    const deleted = await enqueueFor("agent:main:deleted");
    const sending = await enqueueFor("agent:main:deleted");
    const kept = await enqueueFor("agent:main:kept");
    const claimId = await claimDeliveryPlatformSendAttempt(sending, stateDir);
    assert(claimId, "test invariant: the send must own its row");
    await markDeliveryPlatformSendAttemptStarted(sending, stateDir, undefined, claimId);

    await failChatDeliveries({ agentId: "main", sessionKey: "agent:main:deleted" }, stateDir);

    expect((await loadUnfinishedDeliveries(stateDir)).map((entry) => entry.id).toSorted()).toEqual(
      [sending, kept].toSorted(),
    );
    expect(await loadPendingDelivery(deleted, stateDir)).toBeNull();
  });

  it("matches JSONB-exceptional delivery bodies during deleted-session cleanup", () => {
    const database = openDb();
    const anchor = requireNativeSqliteDatabase(database.db);
    const generation = (sessionKey: string) =>
      chatRef({ agentId: "main", storePath: "/store", sessionKey });
    const matchingId = "matching-exceptional";
    const unrelatedId = "unrelated-exceptional";
    const rows = [
      {
        queue_name: outboundDeliveryQueueName({
          sessionGeneration: generation("agent:main:deleted"),
        }),
        id: matchingId,
        entry_json: JSON.stringify({
          id: matchingId,
          sessionGeneration: generation("agent:main:deleted"),
          payloads: [{ text: "exceptional\u0000\uD800" }],
        }),
        enqueued_at: 1,
        retry_count: 0,
        last_attempt_at: null,
        last_error: null,
        platform_send_started_at: null,
        recovery_state: null,
      },
      {
        queue_name: outboundDeliveryQueueName({ sessionGeneration: generation("agent:main:kept") }),
        id: unrelatedId,
        entry_json: JSON.stringify({
          id: unrelatedId,
          sessionGeneration: generation("agent:main:kept"),
          payloads: [{ text: "unrelated\u0000\uD800" }],
        }),
        enqueued_at: 2,
        retry_count: 0,
        last_attempt_at: null,
        last_error: null,
        platform_send_started_at: null,
        recovery_state: null,
      },
    ];
    expect(rows[0]!.entry_json).toContain("\\u0000");
    expect(rows[0]!.entry_json).toContain("\\ud800");

    const compiledQueries: string[] = [];
    const postgres = {
      [Symbol.for("openclaw.postgres-sync-connection")]: true,
      anchor,
      advisoryLockKey: 1n,
      mutationRevision: 0,
      isOpen: true,
      isTransaction: false,
      query(sql: string) {
        compiledQueries.push(sql);
        const resultRows =
          compiledQueries.length === 1
            ? rows.map(({ queue_name, id }) => ({ queue_name, id }))
            : rows;
        const columns =
          compiledQueries.length === 1
            ? [{ name: "queue_name" }, { name: "id" }]
            : [
                { name: "id" },
                { name: "entry_json" },
                { name: "enqueued_at" },
                { name: "retry_count" },
                { name: "last_attempt_at" },
                { name: "last_error" },
                { name: "platform_send_started_at" },
                { name: "recovery_state" },
                { name: "queue_name" },
              ];
        return { rows: resultRows, rowCount: resultRows.length, columns };
      },
      exec() {},
      prepare() {
        throw new Error("PostgreSQL queue reads must use query()");
      },
      close() {},
      releaseIdleTransport() {},
      runTransaction<T>(operation: () => T) {
        return operation();
      },
    } satisfies PostgresSqlConnection;
    const sessionGeneration = generation("agent:main:deleted");

    const ids = readOutboundDeliveriesInDatabase(
      { db: postgres },
      { mode: "pending", sessionGeneration, idsOnly: true },
    );
    const deliveries = readOutboundDeliveriesInDatabase(
      { db: postgres },
      { mode: "pending", sessionGeneration, ids: ids.map(({ id }) => id) },
    );

    expect(ids.map(({ id }) => id).toSorted()).toEqual([matchingId, unrelatedId].toSorted());
    expect(compiledQueries[0]).toContain("pg_input_is_valid");
    expect(compiledQueries[0]).not.toContain("json_valid");
    expect(compiledQueries[0]).not.toContain("json_extract");
    expect(deliveries.map(({ entry }) => entry.id)).toEqual([matchingId]);
    expect(compiledQueries[0]).toMatch(/\bor\b/i);
    expect(compiledQueries[1]).not.toContain("pg_input_is_valid");
    expect(compiledQueries[1]).not.toContain("#>>");
  });

  it("lists matching session IDs without hydrating delivery bodies", async () => {
    const generation = (sessionKey: string) =>
      chatRef({ agentId: "main", storePath: "/store", sessionKey });
    for (let index = 0; index < 8; index += 1) {
      await enqueueTextDelivery({
        payloads: [{ text: "unrelated-" + index + "-" + "x".repeat(128 * 1024) }],
        sessionGeneration: generation("agent:main:kept"),
      });
    }
    const target = await enqueueTextDelivery({
      payloads: [{ text: "deleted-session reply" }],
      sessionGeneration: generation("agent:main:deleted"),
    });

    const input = {
      mode: "pending" as const,
      sessionGeneration: generation("agent:main:deleted"),
      idsOnly: true as const,
    };
    const ids = readOutboundDeliveriesInDatabase(openDb(), input);

    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ id: target });
    expect(ids[0]).not.toHaveProperty("entry");
  });

  it("atomically reserves delivery attempts up to the producer budget", async () => {
    const id = await enqueueTextDelivery({
      payloads: [{ text: "attempt-budget" }],
      maxRetries: 2,
    });
    for (const maxAttempts of [0, Number.NaN]) {
      await expect(reserveDeliveryAttempt(id, maxAttempts, tmpDir())).rejects.toThrow(
        `Invalid delivery attempt budget: ${maxAttempts}`,
      );
    }
    for (const result of [
      { status: "reserved", attemptCount: 1 },
      { status: "reserved", attemptCount: 2 },
      { status: "exhausted", attemptCount: 2 },
    ]) {
      await expect(reserveDeliveryAttempt(id, 2, tmpDir())).resolves.toEqual(result);
    }
    expect(readQueuedEntry(tmpDir(), id).attemptCount).toBe(2);
  });

  it.each(
    ["producer_claimed", "send_attempt_started"].flatMap((stage) =>
      [undefined, "permanent" as const].map((retention) => ({ stage, retention })),
    ),
  )(
    "preserves claimed custody for $stage with $retention retention",
    async ({ stage, retention }) => {
      const stateDir = tmpDir();
      const content = "the current delivery owner still needs these bytes";
      const artifact = await createMedia("000000000092", content);
      const id = await enqueueTextDelivery({
        payloads: [{ text: "claimless-ack-guard", mediaUrl: artifact }],
        completionRetention: retention,
      });
      const attemptId = await claimDeliveryPlatformSendAttempt(id, stateDir);
      assert(attemptId, "test invariant: the unclaimed row must accept a platform claim");
      if (stage === "send_attempt_started") {
        await markDeliveryPlatformSendAttemptStarted(id, stateDir, undefined, attemptId);
      }
      const pending = await loadPendingDelivery(id, stateDir);
      assert(pending, "test invariant: the claimed delivery must be pending");
      expect(pending.recoveryState).toBe(stage);
      const stored = readQueuedEntry(stateDir, id);
      for (const options of [
        undefined,
        {},
        { expectedPlatformSendAttemptId: null },
        { expectedPlatformSendAttemptId: "foreign-claim" },
      ]) {
        const failure = await ackDelivery(id, stateDir, options).catch((error: unknown) => error);

        expect(readStatus(id)).toBe("pending");
        expect(readQueuedEntry(stateDir, id)).toEqual(stored);
        expect(await loadPendingDelivery(id, stateDir)).toEqual(pending);
        expect(await fs.readFile(artifact, "utf8")).toBe(content);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toHaveProperty("message", `Delivery platform claim was lost: ${id}`);
      }

      await ackDelivery(id, stateDir, { expectedPlatformSendAttemptId: attemptId });
      expect(await loadPendingDelivery(id, stateDir)).toBeNull();
      await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
      if (retention) {
        expect(readStatus(id)).toBe("completed");
        expect(readQueuedEntry(stateDir, id)).toMatchObject({
          completionRetention: retention,
          recoveryState: "completed_permanent",
        });
        expect(readQueuedEntry(stateDir, id)).not.toHaveProperty("preparedBatch");
      } else {
        expect(readStatus(id)).toBeUndefined();
      }
    },
  );

  it("claimless ack reads the current retention policy only once", async () => {
    const stateDir = tmpDir();
    const id = "cron-direct-delivery:v1:claimless-current-retention";
    await enqueueStable(id, {
      payloads: [{ text: "retained receipt" }],
      completionRetention: "permanent",
    });
    const database = openDb();
    updateDeliveryQueueEntryInDatabase(database, OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
      ...entry,
      completionRetention,
    }));
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["queue"],
      (sql) =>
        /^\s*select\b/i.test(sql) && /\bfrom\s+"?delivery_queue_entries"?\b/i.test(sql)
          ? "queue"
          : null,
    );
    try {
      runOpenClawStateWriteTransaction((db) => ackDeliveryInDatabase(db, id, stateDir), {
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        database,
      });
      // One pending payload and the two compact custody/receipt reads.
      expect(reads.counts.queue).toBeLessThanOrEqual(3);
    } finally {
      reads.restore();
    }
    expect(readStatus(id)).toBe("completed");
    expect(readQueuedEntry(stateDir, id)).toMatchObject({
      completionRetention,
      recoveryState: "completed_bounded",
    });
  });

  it("preserves and renews the exact explicit owner after an ambiguous platform outcome", async () => {
    const stateDir = tmpDir();
    const id = "cron-direct-delivery:v1:unknown-owner-lease";
    await enqueueStable(id, {
      channel: "forum",
      to: "123",
      payloads: [{ text: "test" }],
      completionRetention,
      requiresProducerClaim: true,
    });
    const claimId = await claimDeliveryPlatformSendAttempt(id, stateDir);
    assert(claimId, "test invariant: explicit producer must own the stable row");
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, undefined, claimId);
    const originalExpiry = Date.now() + 10_000;
    updateDeliveryQueueEntryInDatabase(openDb(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
      ...entry,
      availableAt: originalExpiry,
    }));
    await markDeliveryPlatformOutcomeUnknown(id, stateDir, claimId);
    expect(readQueuedEntry(stateDir, id)).toMatchObject({
      recoveryState: "unknown_after_send",
      platformSendAttemptId: claimId,
      availableAt: originalExpiry,
    });
    const beforeRenewal = Date.now();
    const renewedUntil = await renewDeliveryPlatformSendLease(id, stateDir, claimId);
    expect(renewedUntil).toBeGreaterThanOrEqual(beforeRenewal + 60_000);
    expect(renewedUntil).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(readQueuedEntry(stateDir, id).availableAt).toBe(renewedUntil);
  });

  it("keeps ambiguous post-send evidence across a later unclaimed batch dispatch", async () => {
    const id = await enqueueTextDelivery({
      channel: "forum",
      to: "123",
      payloads: [{ text: "test" }],
    });
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir());
    await markDeliveryPlatformOutcomeUnknown(id, tmpDir());
    await markDeliveryPlatformSendDispatched(id, tmpDir());
    // Downgrading this marker would replay an already-dispatched payload.
    expect(readQueuedEntry(tmpDir(), id).recoveryState).toBe("unknown_after_send");
  });

  it("releases a settled live owner while retaining retryable custody", async () => {
    const id = await enqueueTextDelivery({
      channel: "forum",
      to: "123",
      payloads: [{ text: "test" }],
      requiresProducerClaim: true,
    });
    const claimId = await claimDeliveryPlatformSendAttempt(id, tmpDir());
    expect(claimId).toEqual(expect.any(String));
    await failDelivery(id, "provider failed", tmpDir(), claimId);
    const entry = readQueuedEntry(tmpDir(), id);
    expect(entry).toMatchObject({
      retryCount: 1,
      lastError: "provider failed",
    });
    for (const key of ["availableAt", "producerClaimId", "recoveryState"]) {
      expect(entry).not.toHaveProperty(key);
    }
  });

  it("terminalizes a rejected stable row under its exact crash claim", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const artifact = await createMedia("000000000091", "private rejected media");
      const id = "stable-rejected-after-crash-claim";
      await enqueueStable(id, {
        payloads: [{ mediaUrl: artifact, audioAsVoice: true }],
        requiresProducerClaim: true,
      });
      const claimId = await claimDeliveryPlatformSendAttempt(id, tmpDir());
      assert(claimId, "test invariant: stable rejection must own a producer claim");
      vi.setSystemTime(60_000);
      const claimed = await loadPendingDelivery(id, tmpDir());
      assert(claimed, "test invariant: claimed delivery must remain pending");
      await expect(failPendingDelivery({ id, entry: claimed }, tmpDir())).resolves.toEqual({
        status: "failed",
      });
      expect(readStatus(id)).toBe("failed");
      expect(readQueuedEntry(tmpDir(), id)).toEqual(failedFence(id, 60_000));
      await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a typed no-op when a status race already moved the row", async () => {
    const id = await enqueueTextDelivery({
      channel: "slack",
      to: "C123",
      payloads: [{ text: "blocked" }],
    });
    const entry = await loadPendingDelivery(id, tmpDir());
    assert(entry, "expected pending entry");
    await moveToFailed(id, tmpDir());
    await expect(failPendingDelivery({ id, entry }, tmpDir())).resolves.toEqual({
      status: "not_pending",
    });
    expect(readStatus(id)).toBeUndefined();
    await expect(
      failPendingDelivery(
        {
          id,
          entry: { ...entry, id: "unused-after-owner-removal" },
          expectedPlatformSendAttemptId: "stale-claim",
        },
        tmpDir(),
      ),
    ).resolves.toEqual({ status: "not_pending" });
  });
  it("retains a minimal stable fence that later producers cannot replace", async () => {
    const id = "stable-failed-delivery";
    await enqueueStable(id, {
      channel: "workspace",
      to: "#general",
      payloads: [{ text: "private stable payload" }],
    });
    await moveToFailed(id, tmpDir());
    await ackDelivery(id, tmpDir());
    expect(readStatus(id)).toBe("failed");
    expect(readQueuedEntry(tmpDir(), id)).toEqual(failedFence(id, expect.any(Number)));
    await expect(
      enqueueStable(id, {
        channel: "workspace",
        to: "#general",
        payloads: [{ text: "replacement" }],
      }),
    ).resolves.toEqual({ id, created: false });
  });
});
