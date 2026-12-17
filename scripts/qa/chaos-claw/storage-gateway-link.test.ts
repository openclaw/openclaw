// UNEXECUTED transport-seam definitions; no Gateway, real writer, placement or phase verdict.
import { createHash } from "node:crypto";
import { readlinkSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { it, expect } from "vitest";
import {
  checkedFinishDigest,
  createStorageGatewayLink,
  selectedWarmSlot,
  type WriterLinkOptions,
} from "./storage-gateway-link.js";
import { storagePhase } from "./storage-gateway-peer.js";
import { wire } from "./storage-gateway-wire.js";

const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
it("retained challenge needs the parent's bytes AND the same independently observed prefix, inode and attempt", () => {
  const b = Buffer.from("ready\ncontrol\nselected\n"),
    prefix = Buffer.from("ready\ncontrol\n"),
    sink = { dev: "13", ino: "42" };
  const q = { ...sink, attempt: "test", point: "retained", mainFile: "10:1", sha256: hash(b) };
  expect(checkedFinishDigest(q, b, sink, "test", "10:1", prefix)).toBe(hash(b));
  for (const changed of [
    { ino: "43" },
    { attempt: "other" },
    { sha256: hash(Buffer.from("other")) },
    { mainFile: "10:99" },
  ])
    expect(() =>
      checkedFinishDigest({ ...q, ...changed }, b, sink, "test", "10:1", prefix),
    ).toThrow();
  expect(() =>
    checkedFinishDigest(q, b, sink, "test", "10:1", Buffer.from("different prefix")),
  ).toThrow();
});
it("does not release on the first warm row or a foreign worker, request, generation or C binding", () => {
  const c = { session: "S", run: "C", sendRef: "wire:C", terminalRef: "terminal:C" };
  const slots = [
    {
      pair: { admission: 3, identity: 1 },
      ready: { source: "A" },
      admission: { source: "A", generation: "G", actor: 8, request: 12 },
    },
  ];
  const proof = {
    ...c,
    attempt: "a",
    evidence: "witness:c",
    admission: 3,
    identity: 1,
    source: "A",
    generation: "G",
    actor: 8,
    request: 12,
    mainFile: "0:1",
    prefixSha256: hash(Buffer.from("prefix")),
  };
  const select = (v: typeof proof | undefined) =>
    selectedWarmSlot(v, "a", c, "0:1", proof.prefixSha256, slots);
  expect(select(proof).pair).toEqual(slots[0].pair);
  expect(() => select(undefined)).toThrow();
  for (const bad of [
    { actor: 9 },
    { request: 11 },
    { generation: "other" },
    { source: "B" },
    { identity: 0 },
    { sendRef: "other:C" },
  ])
    expect(() => select({ ...proof, ...bad })).toThrow();
});
it("keeps redacted trusted request phases including R; a phase is not an admission or success", () => {
  for (const runId of ["C", "F", "R"]) {
    const event = {
      type: "diagnostic.phase.completed",
      name: "chat.send.detail.persist.stage",
      seq: 3,
      ts: 5,
      startedAt: 1,
      endedAt: 5,
      durationMs: 2,
      details: { stage: "request", sessionId: "S", runId, extra: "never_export" },
    };
    const row = storagePhase(event, "S");
    expect(row).toMatchObject({ run: runId, name: event.name });
    expect(row).not.toHaveProperty("details");
    expect(row).not.toHaveProperty("status");
    expect(storagePhase(event, "foreign")).toBeUndefined();
    expect(storagePhase({ ...event, name: "chat.send.dispatch" }, "S")).toBeUndefined();
    expect(
      storagePhase({ ...event, details: { ...event.details, stage: "startup" } }, "S"),
    ).toBeUndefined();
  }
});
it.each([
  "copied",
  "initial-run",
  "wrong-process",
  "actual",
  "copied-resolve",
  "wrong-resolve-query",
  "ambiguous-resolve",
  "create-in-resolve-mode",
] as const)("arms only the actual owned create reply: %s", async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), "sr01-link-"));
  const a = await open(join(dir, "data"), "wx+", 0o600),
    z = await open(join(dir, "seal"), "wx+", 0o600);
  const f = async (file: typeof a) => {
    const s = await file.stat({ bigint: true });
    return { file, dev: String(s.dev), ino: String(s.ino) };
  };
  const ac = new AbortController(),
    pid = process.pid,
    boot = "test-boot",
    incoming = new PassThrough(),
    outgoing = new PassThrough();
  const channel = Duplex.from({ readable: incoming, writable: outgoing }),
    remote = Duplex.from({ readable: outgoing, writable: incoming });
  const who = {
    pid,
    ppid: process.pid,
    birth: "100",
    boot,
    pidNs: "pid:[1]",
    mntNs: "mnt:[2]",
    timeNs: readlinkSync("/proc/self/ns/time"),
  };
  let tries = 0,
    stops = 0;
  const existing = mode.includes("resolve");
  const opt: WriterLinkOptions = {
    attempt: "test",
    nonce: "nonce",
    fullCall: "call_mock_QA|fc_item",
    callIdentityRef: "fixture:call",
    ...(existing && { existing: { agentId: "qa" as const, key: "agent:qa:room", sessionId: "S" } }),
    controlEvidence: {
      journal: await f(z),
      capture: {
        attempt: "test",
        nodeClock: "not-used",
        calibrations: [],
        retain: () => undefined,
      },
      anchor: "anchor",
      parentPath: "/not-opened-in-this-test",
      inputSha256: hash(Buffer.from("input")),
      answerSha256: hash(Buffer.from("answer")),
    },
    data: await f(a),
    seal: await f(z),
    signal: ac.signal,
    endNs: String(process.hrtime.bigint() + 5000000000n),
    attestReservedSink: async (q) => ({
      ...q,
      evidence: "fixture:reserved",
      sinkFsid: "fsB",
      designatedFsid: "fsA",
      sinkDomain: "sink",
      designatedDomain: "source",
    }),
    attestServing: async (q) => ({
      ...who,
      listenerPort: q.listenerPort,
      attempt: q.attempt,
      sessionKey: q.sessionKey,
      session: q.session,
      fullCall: q.fullCall,
      callIdentityRef: q.callIdentityRef,
      mainFile: "0:1",
      fileInventoryRef: "fixture:file",
      evidence: "fixture:listener",
    }),
    attestRetention: async (q) => ({
      query: q,
      evidence: "fixture:before",
      mainFsid: "fsA",
      sinkFsid: "fsB",
      mainDomain: "source",
      sinkDomain: "sink",
      mainVolume: "a",
      sinkVolume: "b",
    }),
  };
  const l = createStorageGatewayLink(opt);
  const stub = wire(
    remote,
    "test",
    (m) => {
      if (m.kind === "arm") {
        tries++;
        void stub.send("armed", { session: "S", mainFile: "0:1", phases: false }).catch(() => {});
      }
    },
    () => {},
  );
  try {
    await l.fixtureOption.prepareSink();
    l.fixtureOption.attach(pid, 12345, channel, ac.signal, async () => {
      stops++;
      return { process: "confirmed-stopped", errors: [] };
    });
    await stub.send("hello", { who });
    const original = {
      ok: true,
      runStarted: mode === "initial-run",
      key: "agent:qa:room",
      sessionId: "S",
      entry: { sessionId: "S" },
    };
    const resolved = {
      ok: true,
      key: "agent:qa:room",
      agentId: "qa",
      ...(mode === "ambiguous-resolve" && { candidates: [] }),
    }; // no S on wire
    if (existing && mode !== "create-in-resolve-mode") {
      l.fixtureOption.resolved(
        pid,
        { agentId: "qa", sessionId: mode === "wrong-resolve-query" ? "other" : "S" },
        resolved,
      );
    } else l.fixtureOption.created(mode === "wrong-process" ? pid + 1 : pid, original);
    const result = existing
      ? l.armAfterResolve(mode === "copied-resolve" ? { ...resolved } : resolved)
      : l.armAfterCreate(mode === "copied" ? { ...original } : original);
    if (mode === "actual") {
      expect(await result).toMatchObject({ session: "S", mainFile: "0:1" });
      expect(tries).toBe(1);
    } else {
      await expect(result).rejects.toThrow();
      expect(tries).toBe(0);
    }
    l.cancel();
    const joined = await l.join();
    expect(stops).toBe(1);
    expect(joined.childIO).toBe("unknown"); // stop != writer join
  } finally {
    l.cancel();
    await l.join();
    stub.drop();
    await Promise.all([a.close(), z.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
