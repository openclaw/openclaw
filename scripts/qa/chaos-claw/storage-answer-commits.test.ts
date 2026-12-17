// UNEXECUTED definitions. Real actor/DB owner in the integration case; fixture input is not a live product claim.
import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import { expect, it } from "vitest";
import {
  assistantText,
  sessionScope,
} from "../../../src/agents/sessions/session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "../../../src/agents/sessions/session-manager-reader.test-support.js";
import { SessionManager } from "../../../src/agents/sessions/session-manager.js";
import { upsertSessionEntryCore } from "../../../src/config/sessions/session-accessor.js";
import {
  sr01SubscribeHost,
  srAnswerOpen,
  srAnswerOffer,
  srAnswerEnter,
  srAnswerFresh,
  SR01_HEADER,
  SR01_SLOTS,
  SR01_STRIDE,
  type SR01Bus,
} from "../../../src/infra/sqlite-append-witness.js";
import { sqliteMaintenanceFixture } from "../../../src/infra/sqlite-maintenance-fixture.test-support.js";
import { stageSqliteTransactionState } from "../../../src/infra/sqlite-post-commit.js";
import { runSqliteImmediateTransactionSync } from "../../../src/infra/sqlite-transaction.js";
import { withOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.js";
import { answerCommitFeed, calibrateAnswerBracket } from "./storage-answer-commits.js";
import { openInputJournal } from "./storage-input-stamp.js";
import type { StoragePlan, StorageWindow } from "./storage-outcome.js";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
const bounds = {
  source: "sr01-native:writer",
  target: "qa-clock",
  from: 0,
  until: 100,
  offsetMin: 2.1,
  offsetMax: 2.9,
  ref: "clock:1",
};
it("uses both native bounds and conversion uncertainty, never a late ACK or midpoint", () => {
  const r = calibrateAnswerBracket("writer", "5000001", "7999999", [bounds]);
  expect(r).toMatchObject({ clock: "qa-clock", lo: 7, hi: 11 });
  // A claim at 9 overlaps even if an ACK arrives at 99. A strictly earlier or later claim is distinguishable.
  expect(r.lo > 9 || r.hi < 9).toBe(false);
  expect(6 < r.lo && 12 > r.hi).toBe(true);
  for (const bad of [
    [],
    [bounds, bounds],
    [{ ...bounds, from: 6 }],
    [{ ...bounds, until: 7 }],
    [{ ...bounds, offsetMin: 3 }],
  ]) {
    expect(() => calibrateAnswerBracket("writer", "5000001", "7999999", bad)).toThrow();
  }
  expect(() => calibrateAnswerBracket("writer", "9000000", "8000000", [bounds])).toThrow();
});
it("cannot seal a claimed request as a complete capture while its original frames are outstanding", () => {
  const plan = {
    attempt: "attempt",
    session: "s",
    call: "call_x|fc_y",
    room: "room",
    account: "default",
    nonce: "nonce",
    mainFile: "1:2",
    controlAnswerDigest: h("c"),
  };
  const feed = srAnswerOpen(plan, "agent:main:s", ["c", "f", "r"].map(h));
  try {
    expect(srAnswerOffer()).toBeDefined();
    expect(feed.close().complete).toBe(false);
    expect(srAnswerOffer()).toBeUndefined();
  } finally {
    feed.close();
  }
});
it.each([
  "exact",
  "wrong-key",
  "crossed-tx",
  "no-native",
  "no-install",
  "overlap-calibration",
  "incomplete",
] as const)(
  "projects only the native interval from the retained matching source: %s",
  async (mode) => {
    // Synthetic records at this consumer seam; no actual writer or placement is claimed by this case.
    const dir = await mkdtemp(join(tmpdir(), "sr01-answer-wire-")),
      a = await open(join(dir, "f-ready"), "wx+", 0o600);
    const journal = openInputJournal(dir, "att", "test-journal", []);
    const j = await open(join(dir, "storage-input-observations.jsonl"), "r+");
    const evidence = async (file: typeof a) => {
      const st = await file.stat({ bigint: true });
      return { file, dev: String(st.dev), ino: String(st.ino) };
    };
    try {
      const turns = {
        C: { run: "c", requestKey: "c", input: h("ci"), answer: h("c") },
        F: { run: "f", requestKey: "f", input: h("fi"), answer: h("f") },
        R: { run: "r", requestKey: "r", input: h("ri"), answer: h("r") },
      };
      const plan: StoragePlan = {
        attempt: "att",
        session: "S",
        store: "store",
        branch: "branch",
        anchor: "prior",
        volume: "vol",
        fsid: "fs",
        kernelBuild: "build",
        traceFormatHash: "fmt",
        abi: "v6.12-space-info-flags",
        call: "call_x|fc_y",
        account: "default",
        room: "room",
        nonce: "nonce",
        turns,
      };
      const st = {
        ref: "ref:send",
        attempt: "att",
        origin: "wire" as const,
        clock: "elsewhere",
        lo: 1,
        hi: 2,
      };
      const w: StorageWindow = {
        chat: {
          C: {
            send: {
              ...st,
              session: "S",
              run: "c",
              rpc: "rpc",
              requestKey: "c",
              input: turns.C.input,
            },
          },
        },
        reads: {
          control: {
            ...st,
            origin: "reader",
            ref: "read:1",
            tx: "txReader",
            store: "store",
            session: "S",
            branch: "branch",
            activeBranch: true,
            complete: true,
            lineage: ["prior", "E"],
            userEventIds: ["c:user"],
            rows: [
              {
                kind: "assistant",
                run: "c",
                key: mode === "wrong-key" ? "other" : "E",
                digest: h("c"),
              },
            ],
          },
        },
      };
      const feed = answerCommitFeed(
        "att",
        Object.values(turns).map((t) => t.answer),
        journal.capture,
      );
      const facts = {
        attempt: "att",
        source: "writer",
        turn: "C",
        session: "S",
        key: "agent:qa:s",
        event: "E",
        run: "c",
        command: "W",
        digest: h("c"),
        readySlot: 0,
        mainFile: "0:2",
        actor: 8,
        request: 5,
      };
      const fresh = { transaction: "X", generation: "generation" };
      const rows: Record<string, unknown>[] = [
        { kind: "candidate", monoNs: "1000" },
        { kind: "fresh", monoNs: "3000", ...fresh },
      ];
      if (mode !== "no-native")
        rows.push({
          kind: "native-commit",
          loNs: "5000001",
          hiNs: "7999999",
          monoNs: "8000000",
          ...fresh,
        });
      if (mode !== "no-install")
        rows.push(
          mode === "no-native"
            ? { kind: "install-upper-only", monoNs: "99000000", ...fresh }
            : {
                kind: "installed",
                monoNs: "99000000",
                ...fresh,
                transaction: mode === "crossed-tx" ? "other" : "X",
                nativeSlot: 2,
              },
        );
      rows.push({
        kind: "end",
        monoNs: "100000000",
        ...fresh,
        installed: mode === "no-install" ? 0 : 1,
        bad: 0,
      });
      const lines = rows.map((row, seq) => JSON.stringify({ ...facts, ...row, seq }));
      lines.forEach((line, i) => feed.row(i, line));
      feed.seal({
        count: lines.length,
        sha256: h(lines.join("\n") + "\n"),
        complete: mode !== "incomplete",
      });
      const ready =
        JSON.stringify({
          kind: "ready",
          attempt: "att",
          seq: 0,
          source: "writer",
          role: "thread",
          pid: 1,
          tid: 2,
          boot: "boot",
          processBirth: "12",
          taskBirth: "13",
        }) + "\n";
      await a.writeFile(ready);
      await a.sync();
      const out = await feed.project({
        plan,
        w,
        scope: { attempt: "att", session: "S", key: "agent:qa:s", mainFile: "0:2" },
        journal: await evidence(j),
        fFile: await evidence(a),
        fSha256: h(ready),
        closed: true,
        signal: new AbortController().signal,
        owners: {
          physical: (q) => ({ ...q, evidence: "file:1", store: "store", branch: "branch" }),
        },
        calibrations: mode === "overlap-calibration" ? [bounds, bounds] : [bounds],
        retained: async () => "inventory:1",
      });
      if (mode === "exact") {
        expect(out.commits.C).toMatchObject({
          session: "S",
          run: "c",
          key: "E",
          lo: 7,
          hi: 11,
          origin: "writer",
          store: "store",
        });
        expect(out.commits.C?.ref).toContain("#L3:sha256:");
        expect(out.commits.C).not.toHaveProperty("follows");
      } else expect(out.commits.C).toBeUndefined();
      expect(out.commits.F).toBeUndefined();
      expect(out.commits.R).toBeUndefined();
    } finally {
      journal.close();
      await Promise.all([a.close(), j.close()]);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
const fixture = sqliteMaintenanceFixture();
// Native-transaction seam: synthetic actor/ready identities, REAL tracked file transaction and staged-state callback.
// Not physical attribution. The separate SessionManager case reaches the real actor owner.
it.each([
  "fresh",
  "reuse",
  "wrong-event",
  "savepoint-only",
  "rollback",
  "late-publication-error",
] as const)("does not substitute settlement or publication time for native COMMIT: %s", (mode) => {
  const filename = fixture.file(),
    db = fixture.open(filename, {}, true),
    st = statSync(filename, { bigint: true });
  db.exec("CREATE TABLE answers(k TEXT PRIMARY KEY, v TEXT)");
  if (mode === "reuse") db.prepare("INSERT INTO answers VALUES (?,?)").run("E", "answer");
  const mainFile = st.dev + ":" + st.ino,
    session = "S",
    key = "agent:qa:test",
    event = "E",
    command = randomUUID(),
    source = randomUUID();
  const plan = {
    attempt: "attempt",
    session,
    call: "call_x|fc_y",
    room: "room",
    account: "default",
    nonce: "nonce",
    mainFile,
    controlAnswerDigest: h("answer"),
  };
  const primary: SR01Bus = {
    plan,
    data: new SharedArrayBuffer(4 * SR01_HEADER + SR01_STRIDE * SR01_SLOTS),
  };
  const ready = Buffer.from(
    JSON.stringify({
      kind: "ready",
      role: "thread",
      source,
      attempt: plan.attempt,
      seq: 0,
      pid: process.pid,
      nodeThreadId: threadId,
    }),
  );
  new Uint8Array(primary.data, 4 * SR01_HEADER, ready.length).set(ready);
  Atomics.store(new Int32Array(primary.data), 4, ready.length);
  Atomics.store(new Int32Array(primary.data), 0, 1);
  const feed = srAnswerOpen(plan, key, [h("answer"), h("f"), h("r")]);
  fixture.retain(() => {
    feed.close();
  });
  const target = { sessionKey: key, database: { kind: "file", physicalIdentity: mainFile } };
  const raw = {
    type: "session.actor.appendTranscriptEvent",
    input: {
      commandId: command,
      phaseId: "session-manager.append",
      target,
      append: {
        kind: "metadata",
        input: {
          scope: { sessionId: session },
          event: { type: "message", id: event },
          message: {
            messageJson: JSON.stringify({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "answer" }],
              __openclaw: { runId: "run" },
            }),
          },
        },
      },
    },
  };
  const leave = srAnswerEnter(srAnswerOffer(), { bus: primary, source, readySlot: 0 }, raw, 3, 5),
    gen = randomUUID(),
    sentinel = new Error("owner error");
  const apply = () => {
    const wrote = db.prepare("INSERT OR IGNORE INTO answers VALUES (?,?)").run(event, "answer");
    const result = {
      messageId: mode === "wrong-event" ? "foreign" : event,
      appended: Number(wrote.changes) === 1,
    };
    const receipt = {
      kind: "session-actor-committed",
      phase: "appendTranscriptEvent",
      phaseId: "session-manager.append",
      commandId: command,
      postimage: { target, entry: { sessionId: session } },
      transcript: {
        appendedMessages: [result],
        append: { kind: "metadata", value: { snapshot: { ok: true, value: { result } } } },
      },
    };
    const install = srAnswerFresh(db, receipt, () => ({ identity: mainFile, incarnation: gen }));
    expect(
      stageSqliteTransactionState(db, {
        commit() {
          install?.();
        },
      }),
    ).toBe(true);
    if (mode === "rollback") throw sentinel;
  };
  const actual = () => {
    try {
      if (mode === "savepoint-only")
        runSqliteImmediateTransactionSync(
          db,
          () =>
            runSqliteImmediateTransactionSync(db, apply, {
              operationLabel: "session.actor.appendTranscriptEvent",
            }),
          { operationLabel: "different-owner" },
        );
      else
        runSqliteImmediateTransactionSync(db, apply, {
          operationLabel: "session.actor.appendTranscriptEvent",
        });
      if (mode === "late-publication-error") throw sentinel; // outside the native operation
    } finally {
      leave();
    }
  };
  if (mode === "rollback" || mode === "late-publication-error") {
    let caught;
    try {
      actual();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(sentinel);
  } else actual();
  const cut = feed.close();
  expect(cut.complete).toBe(true);
  const rows = Array.from({ length: cut.count }, (_, i) => JSON.parse(feed.raw(i)!));
  const ok = mode === "fresh" || mode === "late-publication-error";
  expect(rows.filter((x) => x.kind === "native-commit")).toHaveLength(ok ? 1 : 0);
  expect(rows.filter((x) => x.kind === "installed")).toHaveLength(ok ? 1 : 0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM answers WHERE k=?").get(event)?.n).toBe(
    mode === "rollback" ? 0 : 1,
  );
});
it("real keyed actor appends bracket C and R, independent of F detach; no F answer is invented", async () => {
  await withOpenClawTestState({ label: "sr01-answer-commit" }, async (state) => {
    const s = randomUUID(),
      path = join(state.agentDir("main"), "openclaw-agent.sqlite"),
      scope = sessionScope(path, s);
    await upsertSessionEntryCore(scope, { sessionId: s, updatedAt: 1 });
    const st = statSync(path, { bigint: true }),
      digests = ["answer-c", "answer-f", "answer-r"].map(h);
    const plan = {
      attempt: "attempt",
      session: s,
      call: "call_x|fc_y",
      room: "room",
      account: "default",
      nonce: "nonce",
      mainFile: st.dev + ":" + st.ino,
      controlAnswerDigest: digests[0],
    };
    const primary: SR01Bus = {
      plan,
      data: new SharedArrayBuffer(4 * SR01_HEADER + SR01_STRIDE * SR01_SLOTS),
    };
    const detach = sr01SubscribeHost(primary),
      a = srAnswerOpen(plan, scope.sessionKey, digests);
    try {
      await withSelectedTranscriptReader(
        scope,
        async (actor) => {
          expect(actor).toBeDefined();
          const manager = await SessionManager.openAsync(scope, state.workspaceDir),
            cRun = randomUUID(),
            rRun = randomUUID();
          const c = await manager.appendMessageAsync(
            Object.assign(assistantText("answer-c"), { __openclaw: { runId: cRun } }),
          );
          // Stop the F transport as its genuine detach does. This test does not pretend it produced F evidence.
          Atomics.store(new Int32Array(primary.data), 2, 1);
          detach();
          const fSlots = Atomics.load(new Int32Array(primary.data), 0);
          const r = await manager.appendMessageAsync(
            Object.assign(assistantText("answer-r"), { __openclaw: { runId: rRun } }),
          );
          expect(Atomics.load(new Int32Array(primary.data), 0)).toBe(fSlots);
          const cut = a.close();
          expect(cut.complete).toBe(true);
          const rows = Array.from({ length: cut.count }, (_, i) => JSON.parse(a.raw(i)!));
          for (const [turn, event, run] of [
            ["C", c, cRun],
            ["R", r, rRun],
          ]) {
            const group = rows.filter((x) => x.turn === turn);
            expect(group.map((x) => x.kind)).toEqual([
              "candidate",
              "fresh",
              "native-commit",
              "installed",
              "end",
            ]);
            expect(
              group.every(
                (x) =>
                  x.event === event &&
                  x.run === run &&
                  x.session === s &&
                  x.mainFile === plan.mainFile,
              ),
            ).toBe(true);
            const [, fresh, native, installed, end] = group;
            expect(installed).toMatchObject({
              nativeSlot: native.seq,
              transaction: fresh.transaction,
              generation: fresh.generation,
              command: fresh.command,
            });
            expect(
              BigInt(fresh.monoNs) <= BigInt(native.loNs) &&
                BigInt(native.loNs) <= BigInt(native.hiNs) &&
                BigInt(native.hiNs) <= BigInt(installed.monoNs),
            ).toBe(true);
            expect(end).toMatchObject({ installed: 1, bad: 0 });
          }
          expect(rows.filter((x) => x.turn === "F")).toEqual([]);
        },
        true,
      );
    } finally {
      a.close();
      detach();
    }
  });
});
