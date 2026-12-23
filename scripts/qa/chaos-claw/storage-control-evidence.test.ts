// UNEXECUTED definitions. No target, kernel observer or control verdict.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";
import { assistantText } from "../../../src/agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../../../src/agents/sessions/session-manager.js";
import { upsertSessionEntryCore } from "../../../src/config/sessions/session-accessor.js";
import {
  SR01_HEADER,
  SR01_SLOTS,
  SR01_STRIDE,
  sr01Enter,
  sr01AfterGrant,
  sr01Read,
  type SR01Bus,
} from "../../../src/infra/sqlite-append-witness.js";
import { withOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.js";
import {
  freshControlAnswer,
  matchControlDecode,
  observeExisting,
  readRetainedControlWire,
} from "./storage-control-evidence.js";
import type { Frame } from "./storage-gateway-wire.js";
const hash = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const x = {
  inputSha256: hash("input"),
  answerSha256: hash("answer"),
  anchor: "anchor",
  parentPath: "unused",
};
const c = { session: "S", run: "C", sendRef: "na", terminalRef: "na" };
const real = {
  kind: "control-decoded",
  attempt: "test",
  session: "S",
  run: "C",
  event: "E",
  command: "W",
  seq: 4,
  source: "carrier",
  actor: 5,
  request: 7,
  answerDigest: x.answerSha256,
  messageDigest: hash("envelope"),
};
const grant = {
  kind: "control-admitted",
  attempt: "test",
  source: "carrier",
  seq: 5,
  request: 7,
  actor: 5,
  controlSlot: 4,
};
const warm = {
  pair: { admission: 5, identity: 2 },
  ready: { source: "carrier", seq: 2 },
  admission: grant,
};
it("uses the uniquely identified C command rather than any same-session admission", () => {
  const competing = { ...real, command: "otherW", event: "otherE", run: "different-run", seq: 1 };
  const call = (rows: Frame[], entry: unknown, slot = warm) => {
    const prefix: Frame[] = Array.from({ length: 6 }, (_, seq) => ({
      seq,
      kind: "unused",
      attempt: "test",
    }));
    prefix[2] = { kind: "ready", seq: 2, attempt: "test", source: "carrier" };
    for (const row of rows) prefix[Number(row.seq)] = row;
    return matchControlDecode(prefix, [slot], "test", c, x, entry);
  };
  expect(call([competing, real, grant], null)).toMatchObject({
    command: "W",
    event: "E",
    decodedSlot: 4,
  });
  expect(call([real, grant], "E").event).toBe("E");
  expect(() => call([real, grant], "wire-other")).toThrow();
  expect(() => call([competing, grant], null)).toThrow();
  expect(() => call([real, { ...real, command: "retry", seq: 3 }, grant], null)).toThrow();
  expect(() =>
    call([real, grant], null, { ...warm, admission: { ...grant, request: 8 } }),
  ).toThrow();
  expect(() => call([real, { ...grant, controlSlot: 3 }], null)).toThrow();
});
it.each(["selected", "other-text", "wrong-generation", "no-grant"] as const)(
  "keeps raw C decode distinct from its actual grant: %s",
  (mode) => {
    const mainFile = "4:5",
      commandId = randomUUID(),
      gen = randomUUID(),
      source = randomUUID();
    const bus: SR01Bus = {
      plan: {
        attempt: "test",
        session: "S",
        account: "default",
        call: "call_a|fc_b",
        nonce: "n",
        room: "r",
        mainFile,
        controlAnswerDigest: hash("answer"),
      },
      data: new SharedArrayBuffer(4 * SR01_HEADER + SR01_SLOTS * SR01_STRIDE),
    };
    const messageJson = JSON.stringify({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: mode === "other-text" ? "other" : "answer" }],
      __openclaw: { runId: "C" },
    });
    const owner: { databaseIdentity?: { key: string } } = {};
    const leave = sr01Enter(
      { bus, source },
      {
        type: "session.actor.appendTranscriptEvent",
        input: {
          commandId,
          phaseId: "session-manager.append",
          target: { database: { kind: "file", physicalIdentity: mainFile } },
          append: {
            kind: "metadata",
            input: {
              scope: { sessionId: "S" },
              event: { type: "message", id: "E" },
              message: { messageJson },
            },
          },
        },
      },
      7,
      9,
      owner,
    );
    const rows = () =>
      Array.from({ length: SR01_SLOTS }, (_, i) => sr01Read(bus, i)).filter((r) => r !== undefined);
    try {
      expect(rows().some((r) => r.kind === "control-admitted")).toBe(false);
      owner.databaseIdentity = { key: "file:" + mainFile };
      if (mode !== "no-grant")
        sr01AfterGrant({}, "session.actor.appendTranscriptEvent", () => ({
          owner,
          opened: { identity: mainFile, incarnation: gen },
          granted: {
            physicalIdentity: mainFile,
            incarnation: mode === "wrong-generation" ? randomUUID() : gen,
          },
        }));
      const decoded = rows().find((r) => r.kind === "control-decoded"),
        granted = rows().find((r) => r.kind === "control-admitted");
      if (mode === "other-text") {
        expect(decoded).toBeUndefined();
        expect(granted).not.toHaveProperty("controlSlot");
      } else
        expect(decoded).toMatchObject({
          source,
          command: commandId,
          event: "E",
          session: "S",
          run: "C",
          actor: 7,
          request: 9,
          answerDigest: hash("answer"),
        });
      if (mode === "selected")
        expect(granted).toMatchObject({
          source,
          actor: 7,
          request: 9,
          mainFile,
          generation: gen,
          controlSlot: decoded!.seq,
        });
      if (mode === "no-grant" || mode === "wrong-generation") expect(granted).toBeUndefined();
    } finally {
      leave();
    }
  },
);
it("keeps a genuine ID-less final ID-less and rejects a second terminal or crossed epoch", () => {
  const q = {
    turn: "C",
    sessionId: "S",
    sessionKey: "agent:qa:k",
    key: "C",
    rpc: "rpc",
    input: x.inputSha256,
  };
  const evt = {
    turn: "C",
    run: "C",
    seq: 9,
    session: "S",
    sessionKey: q.sessionKey,
    state: "final",
    yielded: false,
    answer: x.answerSha256,
    entry: null,
  };
  const envelope = (fact: unknown, line: number, epoch = 1) => {
    const bytes = Buffer.from(
        JSON.stringify({ attempt: "test", origin: "wire", kind: "ws", value: { epoch, fact } }) +
          "\n",
      ),
      sha256 = hash(bytes);
    return {
      bytes,
      sha256,
      ref: "storage-input-observations.jsonl#L" + line + ":sha256:" + sha256,
    };
  };
  const send = envelope({ kind: "send", req: q }, 1),
    reply = envelope(
      { kind: "reply", req: q, reply: { ok: true, status: "started", run: "C" } },
      2,
    ),
    final = envelope({ kind: "event", event: evt }, 3);
  const run = (items: (typeof send)[], f = final) =>
    readRetainedControlWire(
      items,
      "test",
      q.sessionKey,
      { ...c, sendRef: send.ref, terminalRef: f.ref },
      x,
    );
  expect(run([send, reply, final]).entry).toBeNull();
  expect(() => run([send, reply, final, envelope({ kind: "event", event: evt }, 4)])).toThrow();
  const crossed = envelope({ kind: "event", event: evt }, 3, 2);
  expect(() => run([send, reply, crossed], crossed)).toThrow();
});
it("reopens the actual physical fixture: C:user and exact C event share active lineage, run, envelope and terminal", async () => {
  await withOpenClawTestState({ label: "existing-control-evidence" }, async (state) => {
    const session = randomUUID(),
      run = randomUUID(),
      key = "agent:qa:" + session,
      path = join(state.agentDir("qa"), "openclaw-agent.sqlite");
    const target = { agentId: "qa", sessionKey: key, sessionId: session, storePath: path };
    await upsertSessionEntryCore(target, { sessionId: session, updatedAt: 1 });
    const mgr = await SessionManager.openAsync(target, state.workspaceDir);
    const anchor = await mgr.appendCustomEntryAsync("prior-fixture-anchor"); // fixture setup ONLY, not a runtime/driver step
    const st = statSync(path, { bigint: true }),
      scope = {
        agent: "qa",
        attempt: "test",
        key,
        physical: session,
        mainFile: st.dev + ":" + st.ino,
      };
    const config = { ...x, anchor, parentPath: realpathSync(path) };
    expect(observeExisting(scope, anchor, config.parentPath).physical).toBe(session);
    expect(() =>
      observeExisting({ ...scope, physical: "foreign" }, anchor, config.parentPath),
    ).toThrow();
    const input = {
      role: "user" as const,
      content: "input",
      timestamp: 2,
      idempotencyKey: run + ":user",
    };
    await mgr.appendMessageAsync(input);
    const msg = Object.assign(assistantText("answer"), { __openclaw: { runId: run } });
    const eid = await mgr.appendMessageAsync(msg);
    await upsertSessionEntryCore(target, {
      sessionId: session,
      updatedAt: 3,
      endedAt: 3,
      status: "done",
      lastRunId: run,
    });
    const md = hash(
      JSON.stringify(msg, (_k, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ),
    );
    const read = () => freshControlAnswer(scope, config, { ...c, session, run }, "rpc", eid, md);
    expect(read().read).toMatchObject({ session, event: eid, run, messageDigest: md });
    expect(() =>
      freshControlAnswer(scope, config, { ...c, session, run }, "rpc", randomUUID(), md),
    ).toThrow();
    await mgr.branchAsync(anchor);
    await mgr.appendMessageAsync(assistantText("different branch"));
    expect(read).toThrow();
  });
});
