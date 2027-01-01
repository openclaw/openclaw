import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { collectSessionMemoryEntries } from "./session-memory-entry.worker.test-support.js";

type Scope = Parameters<typeof replaceTranscriptEventsSync>[0];
function userEvent(id: string, content: string) {
  return { type: "message", id, message: { role: "user", content } };
}
function replace(scope: Scope, events: ReturnType<typeof userEvent>[]) {
  expect(replaceTranscriptEventsSync(scope, events)).toBe(true);
}
function scopeFor(storePath: string, sessionId: string) {
  return { agentId: "main", sessionId, sessionKey: `agent:main:chat:${sessionId}`, storePath };
}
const contentEntry = (content: string) => ({ entry: { content } });
const bodyReads = (queries: readonly string[]) =>
  queries.filter((sql) => sql.includes(' as "event_json"'));
function observeReads() {
  const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
  return Object.assign(observer, { [Symbol.dispose]: () => observer.restore() });
}

it("batches export metadata while observing committed appends, rewrites and cold transitions", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-batch" }, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const scopes = Array.from({ length: 12 }, (_, index) =>
      scopeFor(storePath, `session-${index}`),
    );
    for (const [index, scope] of scopes.entries()) {
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      replace(scope, [userEvent(`question-${index}`, `Preference ${index}.`)]);
    }
    const requests = scopes.map((scope) => ({ absPath: scope.sessionKey, options: scope }));
    const readBatch = async (expectedPayloadReads = 1) => {
      using observer = observeReads();
      const entries = await collectSessionMemoryEntries(requests);
      const count = (pattern: RegExp) => observer.queries.filter((sql) => pattern.test(sql)).length;
      expect({
        counts: observer.queries.filter(
          (sql) => /\bcount\(/i.test(sql) && /transcript_events/i.test(sql),
        ).length,
        cold: count(/\bfrom\s+"session_transcript_cold_archives"/i),
        bodies: bodyReads(observer.queries).length,
      }).toEqual({ counts: 2, cold: 0, bodies: expectedPayloadReads });
      return entries;
    };

    const initial = await readBatch();
    expect(initial).toMatchObject(
      scopes.map((_, index) => contentEntry(`User: Preference ${index}.`)),
    );
    expect(await readBatch(0)).toEqual(initial);
    channel("openclaw.memory.critical").publish(undefined);
    expect(await readBatch()).toEqual(initial);
    expect(await readBatch(0)).toEqual(initial);

    expect(
      appendTranscriptMessageSync(scopes[0]!, {
        eventId: "answer",
        message: { role: "assistant", content: "The committed answer." },
      }),
    ).toMatchObject({ ok: true });
    replace(scopes[1]!, [userEvent("replacement", "The rewritten preference.")]);
    runOpenClawAgentWriteTransaction(
      (database) => {
        const db = database.db;
        db.prepare(
          `INSERT INTO session_transcript_cold_archives
            (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes,
             archive_bytes, last_seq, archived_at, storage)
           VALUES (?, 'cold-generation', 'fixture.jsonl.zst', ?, 1, 1, 1, 0, 1, 'file')`,
        ).run(scopes[2]!.sessionId, "0".repeat(64));
        db.prepare("DELETE FROM transcript_events WHERE session_id = ?").run(scopes[2]!.sessionId);
      },
      { agentId: "main", env: state.env },
    );

    expect(await readBatch()).toMatchObject([
      contentEntry("User: Preference 0.\nAssistant: The committed answer."),
      contentEntry("User: The rewritten preference."),
      { cold: true },
      ...scopes.slice(3).map((_, index) => contentEntry(`User: Preference ${index + 3}.`)),
    ]);
  });
});

it("keeps repeated sessions isolated by their admitted input bounds", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-fences" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "shared");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    replace(scope, [
      userEvent("first", "First."),
      userEvent("second", "Second."),
      userEvent("third", "Third."),
    ]);
    const request = { absPath: scope.sessionKey, options: scope };
    const requests = ["second", "third"].map((entryId) => {
      const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId });
      assert(anchor, `Expected persisted input anchor for ${entryId}`);
      return {
        absPath: request.absPath,
        options: request.options,
        admission: { ...anchor, logicalTurnId: entryId, role: "user" as const },
      };
    });
    let payloadBindings = 0;
    const observer = observeSqliteReadSql(
      requireNodeSqlite().StatementSync.prototype,
      (sql, bindings) => {
        if (sql.includes(' as "event_json"')) {
          payloadBindings += bindings.length;
        }
      },
    );
    try {
      expect(await collectSessionMemoryEntries(requests)).toMatchObject([
        contentEntry("User: First."),
        contentEntry("User: First.\nUser: Second."),
      ]);
      expect(bodyReads(observer.queries)).toHaveLength(1);
      expect(payloadBindings).toBeLessThanOrEqual(4);
    } finally {
      observer.restore();
    }
  });
});

it("waits for delivery before reading later export batches and retries a failed delivery", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-delivery" }, async (state) => {
    const requests = Array.from({ length: 3 }, (_, index) => {
      const options = scopeFor(path.join(state.sessionsDir(), "sessions.json"), `d-${index}`);
      return { absPath: options.sessionKey, options };
    });
    const body = "bounded fixture ".repeat(150_000);
    for (const { options } of requests) {
      replaceSessionEntrySync(options, { sessionId: options.sessionId, updatedAt: 1 });
      replace(options, [userEvent("initial", body)]);
    }
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
    const pending = collectSessionMemoryEntries(requests, async (index, value) => {
      expect(index).toBe(0);
      assert("entry" in value && value.entry, "Expected a hot export");
      expect(value.entry.content).toMatch(/^User: bounded fixture .*fixture$/s);
      entered.resolve();
      await resume.promise;
      throw new Error("delivery unavailable");
    });
    const observed = pending.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Export finished before delivery was acknowledged",
      );
      expect(bodyReads(observer.queries)).toHaveLength(1);
      resume.resolve();
      await expect(pending).rejects.toThrow("delivery unavailable");
    } finally {
      resume.resolve();
      await observed;
      observer.restore();
    }
    replace(requests[2]!.options, [userEvent("newer", "Later. ".repeat(684_000))]);
    const delivered: number[] = [];
    expect(
      await collectSessionMemoryEntries([...requests, requests[2]!], async (index, value) => {
        delivered.push(index);
        if (index >= 2) {
          expect(value).toMatchObject(
            contentEntry(expect.stringMatching(/^(User: Later\.( Later\.)*\n?){6000}$/)),
          );
        }
      }),
    ).toHaveLength(4);
    expect(delivered).toEqual([0, 1, 2, 3]);
  });
});

const sliceRows = () =>
  Array.from({ length: 6 }, (_, index) =>
    userEvent(`row-${index}`, `row${index} `.repeat(200_000)),
  );

function recordModelPrompt(scope: ReturnType<typeof scopeFor>, eventId: string) {
  const resolved = resolveSqliteTranscriptScope(scope);
  const generation = runOpenClawAgentWriteTransaction((database) => {
    for (const row of readTranscriptEventRows(database, scope.sessionId)) {
      const event: unknown = JSON.parse(row.eventJson);
      if (!isRecord(event) || event.id !== eventId) {
        continue;
      }
      assert(isRecord(event.message) && event.message.role === "user");
      const text = event.message.content;
      const message = {
        ...event.message,
        __openclaw: { modelPromptProjection: { version: 1, text } },
      };
      return rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
        { seq: row.seq, event: { ...event, message }, expectedEventJson: row.eventJson },
      ]);
    }
    return assert.fail(`Missing transcript event ${eventId}`);
  }, toDatabaseOptions(resolved));
  expect(generation).toBeUndefined();
}

it("finishes a sliced export while the chat keeps receiving messages", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-appends" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "appends");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    replace(scope, sliceRows());
    const request = { absPath: scope.sessionKey, options: scope, pages: true };
    let appends = 0;
    let resets = 0;
    const [during] = await collectSessionMemoryEntries([request], undefined, (_index, update) => {
      resets += "reset" in update ? 1 : 0;
      const question = userEvent(`question-${appends++}`, "Concurrent question.");
      expect(
        appendTranscriptMessageSync(scope, { eventId: question.id, message: question.message }),
      ).toMatchObject({ ok: true });
      recordModelPrompt(scope, question.id);
    });
    assert(during && "entry" in during && during.entry, "Expected a hot export");
    expect(appends).toBeGreaterThan(1);
    expect(resets).toBe(0);
    expect(during.entry.content.startsWith("User: row0 row0")).toBe(true);
    expect(during.entry.content).not.toContain("Concurrent question.");
    const [after] = await collectSessionMemoryEntries([request]);
    assert(after && "entry" in after && after.entry, "Expected a hot export");
    expect(after.entry.content).toBe(
      during.entry.content + "\nUser: Concurrent question.".repeat(appends),
    );
  });
});

it("resets a raw message export when a read row gets its model prompt", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-raw" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "raw");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    replace(scope, sliceRows());
    let resets = 0;
    let messages: unknown[] = [];
    const request = { absPath: scope.sessionKey, options: scope, pages: false, messages: true };
    await collectSessionMemoryEntries([request], undefined, (_index, update) => {
      if ("reset" in update) {
        resets++;
        messages = [];
        return;
      }
      messages.push(...(update.page.messages ?? []).map(({ message }) => message));
      if (resets === 0 && messages.length === 1) {
        recordModelPrompt(scope, "row-0");
      }
    });
    expect(resets).toBe(1);
    expect(messages).toHaveLength(6);
    expect(messages[0]).toHaveProperty("__openclaw.modelPromptProjection.version", 1);
  });
});

it.each([true, false])("resets a replaced sliced export (rendered pages: %s)", async (pages) => {
  await withOpenClawTestState({ label: "session-memory-entry-restart" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "restart");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const rows = sliceRows();
    replace(scope, rows);
    const updates: string[] = [];
    const observedMessages: string[] = [];
    let replaced = false;
    const [exported] = await collectSessionMemoryEntries(
      [{ absPath: scope.sessionKey, options: scope, pages, messages: !pages }],
      undefined,
      (_index, update) => {
        updates.push("reset" in update ? "reset" : "page");
        if ("reset" in update) {
          observedMessages.length = 0;
        } else if (!pages) {
          expect(update.page.lines).toEqual([]);
          for (const { message } of update.page.messages ?? []) {
            assert(message && typeof message === "object" && "content" in message);
            assert(typeof message.content === "string");
            observedMessages.push(message.content.split(" ")[0]!);
          }
        }
        if (!replaced) {
          replaced = true;
          replace(scope, [...rows, userEvent("concurrent", "Concurrent question.")]);
        }
      },
    );
    assert(exported && "entry" in exported && exported.entry, "Expected a hot export");
    expect(updates).toContain("reset");
    expect(updates.indexOf("reset")).toBeGreaterThan(0);
    if (pages) {
      expect(exported.entry.content.startsWith("User: row0 row0")).toBe(true);
      expect(exported.entry.content.endsWith("\nUser: Concurrent question.")).toBe(true);
      expect(exported.entry.lineCount).toBe(exported.entry.content.split("\n").length);
    } else {
      expect(observedMessages).toEqual([
        "row0",
        "row1",
        "row2",
        "row3",
        "row4",
        "row5",
        "Concurrent",
      ]);
    }
  });
});

it("skips only cron mirrors during SQLite ingestion and keeps them in exports", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-automation" }, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const events = [
      userEvent("question", "Morning check-in."),
      { type: "message", id: "answer", message: { role: "assistant", content: "Good morning!" } },
      {
        type: "message",
        id: "cron-mirror",
        message: {
          role: "assistant",
          content: "Cron digest delivered.",
          provider: "openclaw",
          model: "automation-result",
          openclawAutomation: { kind: "cron", jobId: "daily-digest", runId: "cron:daily-digest:1" },
        },
      },
      {
        type: "message",
        id: "subagent-mirror",
        message: {
          role: "assistant",
          content: "Subagent finished task.",
          openclawAutomation: { kind: "subagent-completion" },
        },
      },
    ];
    const ingestion = scopeFor(storePath, "automation-ingestion");
    const exported = scopeFor(storePath, "automation-export");
    for (const scope of [ingestion, exported]) {
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      expect(replaceTranscriptEventsSync(scope, events)).toBe(true);
    }

    const [ingested, plain] = await collectSessionMemoryEntries([
      { absPath: ingestion.sessionKey, options: { ...ingestion, forIngestion: true } },
      { absPath: exported.sessionKey, options: exported },
    ]);

    expect(ingested).toMatchObject(
      contentEntry(
        "User: Morning check-in.\nAssistant: Good morning!\nAssistant: Subagent finished task.",
      ),
    );
    expect(plain).toMatchObject(
      contentEntry(
        [
          "User: Morning check-in.",
          "Assistant: Good morning!",
          "Assistant: Cron digest delivered.",
          "Assistant: Subagent finished task.",
        ].join("\n"),
      ),
    );
  });
});
