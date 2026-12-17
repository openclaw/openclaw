// UNEXECUTED proposal. Reader-owner regressions, not writer/receiver/physical-controller proof.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { expect, it } from "vitest";
import {
  assistantText,
  withSessionState,
} from "../../../src/agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../../../src/agents/sessions/session-manager.js";
import { upsertSessionEntryCore } from "../../../src/config/sessions/session-accessor.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import {
  captureFromWriterEvidence,
  captureStorage,
  compareStorageReads,
  retainStorageRead,
  type ReaderPlan,
  type Turn,
  type WriterLookup,
} from "./storage-fresh-reader.js";

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const canonical = (x: unknown) =>
  sha(
    JSON.stringify(x, (_k, v: unknown) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    ),
  );
const observe = (key: string, s: string, text: string, answer: string): Turn => ({
  key,
  rpc: { id: randomUUID(), key, run: key, session: s, inputTextSha256: sha(text) },
  expectedAnswerTextSha256: sha(answer),
});
const input = (t: Turn, text: string) => ({
  role: "user" as const,
  content: text,
  timestamp: 1,
  idempotencyKey: t.key + ":user",
});
const reply = (t: Turn, text: string) =>
  Object.assign(assistantText(text), { __openclaw: { runId: t.rpc!.run } });
type Snapshot = Extract<ReturnType<typeof captureStorage>, { kind: "read" }>;
function opened(v: ReturnType<typeof captureStorage>): asserts v is Snapshot {
  expect(v.kind).toBe("read");
  if (v.kind !== "read") throw new Error(v.reason);
}

async function fixture(
  body: (x: {
    manager: SessionManager;
    p: ReaderPlan;
    c: Snapshot;
    b: Snapshot;
    last: Snapshot;
    w: WriterLookup;
    expected: string;
    original: string;
    preRef: string;
  }) => void | Promise<void>,
) {
  const s = randomUUID(),
    attempt = randomUUID();
  await withSessionState(s, async ({ scope, state }) => {
    const file = realpathSync(scope.storePath),
      st = statSync(file, { bigint: true });
    const manager = await SessionManager.openAsync(scope, state.workspaceDir);
    const control = observe(randomUUID(), s, "control-in", "control-out");
    const fault = observe(randomUUID(), s, "fault-in", "fault-out");
    const fresh = observe(randomUUID(), s, "fresh-in", "fresh-out");
    const p: ReaderPlan = {
      attempt,
      agent: scope.agentId,
      key: scope.sessionKey,
      physical: s,
      path: file,
      mainFile: st.dev + ":" + st.ino,
      control,
      fault: { key: fault.key },
      fresh: { key: fresh.key },
    };
    // Only fixture setup uses the normal writer; captureStorage itself only opens fresh read-only handles.
    const settle = async (run: string, status: "done" | "failed", endedAt: number) => {
      await upsertSessionEntryCore(scope, {
        sessionId: s,
        updatedAt: endedAt,
        status,
        endedAt,
        lastRunId: run,
        abortedLastRun: false,
      });
    };
    await manager.appendMessageAsync(input(control, "control-in"));
    await manager.appendMessageAsync(reply(control, "control-out"));
    await settle(control.key, "done", 10);
    const c = captureStorage(p, "control");
    opened(c);
    p.fault = fault;
    const call = "call_original|fc_whole_suffix",
      receiver = randomUUID();
    await manager.appendMessageAsync(input(fault, "fault-in"));
    const original = {
      ...makeTextToolResult(call, "message", "synthetic", false, 2),
      __openclaw: { trace: "retained" },
      details: {
        message: {
          id: receiver,
          direction: "outbound",
          accountId: "default",
          conversation: { id: "room", kind: "channel" },
          text: "nonce",
        },
      },
    };
    const stored = { ...original, __openclaw: { ...original.__openclaw, runId: fault.key } };
    const event = await manager.appendMessageAsync(stored);
    // Exact IDs/digests for this reader fixture only. Writer v3 owns the independent emitter join.
    const expected = canonical(stored),
      before = canonical(original);
    const w: WriterLookup = {
      attempt,
      mainFile: p.mainFile,
      session: s,
      run: fault.key,
      call,
      receiver,
      command: randomUUID(),
      event,
      returnDigest: before,
      expectedAppendDigest: expected,
      appendDigest: expected,
      wireSha256: sha(JSON.stringify(stored)),
      toolReturnRef: "sha256:" + sha("unit-ref") + ":2",
    };
    await manager.appendMessageAsync(reply(fault, "fault-out")); // E is now an ancestor, not the current leaf
    await settle(fault.key, "done", 20);
    const b = captureStorage(p, "before-return", w);
    opened(b);
    const preRef = await retainStorageRead(b, async (bytes) => sha(bytes));
    p.fresh = { ...fresh, rpc: { ...fresh.rpc!, afterSnapshot: preRef } };
    await manager.appendMessageAsync(input(fresh, "fresh-in"));
    await manager.appendMessageAsync(reply(fresh, "fresh-out"));
    await settle(fresh.key, "done", 30);
    const last = captureStorage(p, "returned", w);
    opened(last);
    await body({ p, c, b, last, w, expected, original: before, preRef, manager });
  });
}
it("uses fresh WAL views and reads S/E on the active ancestry; the original and appended digests remain distinct", async () => {
  await fixture(({ c, b, last, expected, original, w }) => {
    expect(expected).not.toBe(original);
    expect(b.leaf).not.toBe(w.event);
    expect(b.tool).toMatchObject({
      observation: "keyed-active",
      sameCallCount: 1,
      stored: [
        { onBranch: true, matchesIds: true, matchesAppend: true, storedEnvelopeDigest: expected },
      ],
      lookup: { returnDigest: original, appendDigest: expected },
    });
    expect(last.tool?.stored[0]?.storedEnvelopeDigest).toBe(expected);
    expect(new Set([c.connection, b.connection, last.connection]).size).toBe(3);
    expect(compareStorageReads(c, b, last)).toMatchObject({
      kind: "observations",
      controlPair: true,
      controlTerminal: true,
      controlPrefixAtFault: true,
      controlPrefixAfterReturn: true,
      controlPairStillBound: true,
      faultLifecycleBeforeReturn: true,
      freshRpcReferencesBeforeRead: true,
      returnedTerminal: true,
      freshPair: true,
      freshAfterCheckpoint: true,
    });
    expect(last.terminal.matched).toBe(false); // fresh terminal must not be reassigned to F
  });
});
it("does not turn absent E, a different physical session, or a different item suffix into the requested result", async () => {
  await fixture(({ p, w }) => {
    const absent = captureStorage(p, "returned", { ...w, event: randomUUID() });
    opened(absent);
    expect(absent).toMatchObject({
      coverage: "partial",
      tool: { observation: "absent-at-snapshot", stored: [], sameCallCount: 1 },
    });
    expect(absent).not.toHaveProperty("rollback");
    const suffix = captureStorage(p, "returned", { ...w, call: "call_original|fc_different" });
    opened(suffix);
    expect(suffix).toMatchObject({
      coverage: "partial",
      tool: { stored: [{ matchesIds: false }] },
    });
    const other = captureStorage({ ...p, physical: randomUUID() }, "returned", w);
    expect(other.kind).toBe("partial");
    expect(captureStorage({ ...p, mainFile: "0:1" }, "returned", w).kind).toBe("partial");
  });
});
it("retains a mismatched stored digest and does not accept an unacknowledged or reused checkpoint", async () => {
  await fixture(async ({ p, b, c, last, w }) => {
    const bad = sha("other payload");
    const mismatch = captureStorage(p, "returned", {
      ...w,
      expectedAppendDigest: bad,
      appendDigest: bad,
    });
    opened(mismatch);
    expect(mismatch).toMatchObject({
      coverage: "partial",
      tool: { stored: [{ matchesAppend: false }] },
    });
    await expect(retainStorageRead(b, async () => sha("wrong bytes"))).rejects.toThrow(
      "unacknowledged",
    );
    expect(compareStorageReads(c, last, last).kind).toBe("partial");
    const stale = captureStorage(
      {
        ...p,
        fresh: { ...p.fresh, rpc: { ...p.fresh.rpc!, afterSnapshot: sha("other snapshot") } },
      },
      "returned",
      w,
    );
    opened(stale);
    expect(compareStorageReads(c, b, stale)).toMatchObject({ freshRpcReferencesBeforeRead: false });
  });
});
it("reads a retained writer file, selects its actual event, and does not use it after a failed finish or substituted bytes", async () => {
  await fixture(({ p, w }) => {
    const attempt = p.attempt;
    const ret = {
      attempt,
      seq: 0,
      kind: "tool-return",
      session: w.session,
      run: w.run,
      receiver: w.receiver,
      call: w.call,
      digest: w.returnDigest,
      expectedAppendDigest: w.expectedAppendDigest,
      storageForm: "add-run-id",
    };
    const toolReturnRef = "sha256:" + sha(JSON.stringify(ret)) + ":0";
    const bind = {
      attempt,
      seq: 1,
      kind: "host-bind",
      event: w.event,
      command: w.command,
      session: w.session,
      run: w.run,
      receiver: w.receiver,
      call: w.call,
      returnDigest: w.returnDigest,
      appendDigest: w.appendDigest,
      wireSha256: w.wireSha256,
      toolReturnRef,
    };
    const decoded = {
      ...bind,
      seq: 2,
      kind: "decoded",
      source: randomUUID(),
      actor: "actor-Q",
      request: 5,
    };
    const admitted = {
      attempt,
      seq: 3,
      kind: "admitted",
      source: decoded.source,
      actor: decoded.actor,
      request: decoded.request,
      generation: "gen-Q",
      transaction: 9,
      mainFile: p.mainFile,
      openedRole: "main",
      command: w.command,
      event: w.event,
    };
    // Unit boundary: upstream transportComplete is a supplied fixture fact, not an actual sink finish.
    const bytes = Buffer.from(
      [ret, bind, decoded, admitted].map((r) => JSON.stringify(r) + "\n").join(""),
    );
    const file = {
      finish: { transportComplete: true, bytes: bytes.length },
      bytes,
      sha256: sha(bytes),
    };
    const v = captureFromWriterEvidence(p, "returned", file);
    expect(v).toMatchObject({
      selection: "selected",
      snapshot: {
        tool: { lookup: { toolReturnRef, event: w.event }, stored: [{ matchesAppend: true }] },
      },
    });
    for (const bad of [
      { ...file, sha256: sha("different") },
      { ...file, finish: { ...file.finish, transportComplete: false } },
    ]) {
      expect(captureFromWriterEvidence(p, "returned", bad)).toMatchObject({
        selection: "partial",
        snapshot: { kind: "read", coverage: "partial", tool: null },
      });
    }
  });
});
it("does not count an identified event on an abandoned branch as active", async () => {
  await fixture(async ({ p, w, c, manager }) => {
    await manager.branchAsync(c.control.answers[0].event);
    await manager.appendMessageAsync(assistantText("different branch"));
    const v = captureStorage(p, "returned", w);
    expect(v).toMatchObject({
      kind: "read",
      coverage: "partial",
      tool: { observation: "off-branch", stored: [{ onBranch: false }] },
    });
  });
});
it("does not treat a terminal belonging to the subsequent run as a matched terminal before the fresh send", async () => {
  await fixture(({ p, c, last, w }) => {
    const tooLate = captureStorage({ ...p, fresh: { key: p.fresh.key } }, "before-return", w);
    opened(tooLate);
    expect(tooLate.terminal.lastRun).toBe(p.fresh.rpc!.run);
    expect(tooLate.terminal.matched).toBe(false);
    expect(tooLate.gaps).toContain("terminal-unmatched");
    expect(tooLate.fresh.inputs.length).toBe(1); // independent physical scan, even without the submitted-R receipt
    expect(compareStorageReads(c, tooLate, last).kind).toBe("partial"); // out-of-order capture
  });
});
