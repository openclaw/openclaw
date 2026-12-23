import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  validLiveCut,
  sameTraceCut,
  bindAnswerTiming,
  readPlanAtCut,
  designateWriterResponse,
  directWriterLaunch,
  sendDesignated,
  writerTurn,
  requirePreReturn,
  retainBeforeReturn,
  storageTurnInputs,
  validActivation,
} from "./storage-driver.ts";
import type { Capture } from "./storage-input-stamp.ts";
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.ts";

const st = (origin: Stamp["origin"], ref: string, at: number): Stamp => ({
  origin,
  ref,
  attempt: "test",
  clock: "test-clock",
  lo: at,
  hi: at,
});
const scope = {
  attempt: "test",
  session: "s",
  key: "agent:qa:main",
  document: "pane",
  store: "db",
  branch: "branch",
  volume: "v",
  fsid: "fs",
  pid: 2,
  call: "call_x|fc_x",
  room: "channel:qa-storage-test",
  nonce: "N",
  anchor: "prior",
};
const a = st("receiver", "accept", 2);
const pressure = {
  ...st("allocator", "pressure", 3),
  volume: "v",
  fsid: "fs",
  layout: "separate" as const,
  preSample: "pre",
  activeSample: "during",
  metadata: "metadata",
  data: "data",
  reserve: "reserve",
  unallocated: "blocks",
};
const stop = {
  ...st("controller", "stopped", 4),
  volume: "v",
  fsid: "fs",
  kind: "activation-stop-filler" as const,
  state: "stopped" as const,
  allocations: "retained" as const,
  acceptanceRef: "accept",
  pressureRef: "pressure",
  allocationSet: "alloc",
  retainedSample: "frozen",
};
const relief = {
  ...st("controller", "relief", 9),
  volume: "v",
  fsid: "fs",
  kind: "capacity-restored" as const,
  allocationSet: "alloc",
  returnedSample: "after",
};
type Snapshot = NonNullable<StorageWindow["reads"]["preReturn"]>;
function sample(): Snapshot {
  return {
    ...st("reader", "preR", 10),
    tx: "fresh",
    store: "db",
    session: "s",
    branch: "branch",
    activeBranch: true,
    complete: true,
    userEventIds: ["K0:user"],
    lineage: ["prior", "K0:user", "C-answer"],
    rows: [
      { key: "K0:user", kind: "input", run: "K0", digest: "ci" },
      { key: "C-answer", kind: "assistant", run: "K0", digest: "ca" },
      { key: "C-success", kind: "terminal-success", run: "K0", digest: "terminal" },
    ],
  };
}
const marker = {
  ref: "query",
  tx: "fresh",
  store: "db",
  session: "s",
  branch: "branch",
  digest: "ri",
  count: 0,
  complete: true,
};
const cw = { turn: "C" as const, ref: "wire", run: "K0", key: "K0", rpc: "req", epoch: 1 };
const pre = (r: Snapshot, m = marker) =>
  requirePreReturn(
    { snapshot: r, markerLookup: m },
    scope,
    "C-answer",
    cw,
    { input: "ci", answer: "ca" },
    "ri",
    [{ ...r, ref: "C-read", tx: "control" }],
    relief,
  );
describe("SR-01 mounted driver guardrails (no driver or physical controller started)", () => {
  it("admits stopped-with-allocations-retained, not a safety stop or mere stop request", () => {
    expect(validActivation(scope, a, pressure, stop)).toBe(true);
    expect(validActivation(scope, a, pressure, { ...stop, kind: "safety" })).toBeFalsy();
    expect(validActivation(scope, a, pressure, { ...stop, state: "requested" })).toBeFalsy();
    expect(validActivation(scope, a, pressure, { ...stop, allocations: "released" })).toBeFalsy();
    expect(validActivation(scope, a, pressure, { ...stop, acceptanceRef: "sibling" })).toBeFalsy();
    expect(validActivation(scope, { ...a, hi: stop.lo }, pressure, stop)).toBeFalsy();
    expect(validActivation(scope, a, { ...pressure, fsid: "other" }, stop)).toBeFalsy();
  });
  it("requires a fresh, post-relief retained-marker query and the actual control branch", () => {
    expect(pre(sample()).ref).toBe("preR");
    expect(() => pre({ ...sample(), lineage: ["prior"] })).toThrow();
    expect(() => pre({ ...sample(), tx: "control" })).toThrow();
    expect(() => pre({ ...sample(), lo: 9 })).toThrow();
    expect(() => pre(sample(), { ...marker, count: 1 })).toThrow();
    expect(() => pre(sample(), { ...marker, tx: "other" })).toThrow();
    expect(() =>
      pre({
        ...sample(),
        rows: [...sample().rows, { kind: "pending", key: "queued", run: "other", digest: "ri" }],
      }),
    ).toThrow();
  });
  it("keeps the three UI inputs distinct and preserves the entire model call/item pairing", () => {
    const s = storageTurnInputs("attempt");
    expect(new Set(Object.values(s.markers).map((v) => v.input)).size).toBe(3);
    expect(s.callId + "|" + s.itemId).toMatch(/^call_[a-f0-9]{24}\|fc_[a-f0-9]{24}$/u);
    expect(() => storageTurnInputs("a/b")).toThrow();
  });
  it("writes and rereads the exact pre-R cut, refuses overwrite, and cannot deliver without receipt", async () => {
    const root = await mkdtemp(join(tmpdir(), "sr01-driver-"));
    const cut = { snapshot: sample(), markerLookup: marker };
    try {
      const cap = {
        attempt: "test",
        nodeClock: "test-clock",
        calibrations: [],
        retain: () => "journal:pre-R",
      };
      const seal = await retainBeforeReturn(root, cut, cap, relief.ref);
      expect(seal.seal.ref).toBe("journal:pre-R");
      expect(seal.retained.snapshot).toEqual(cut.snapshot);
      expect(seal.retained.snapshot).not.toBe(cut.snapshot);
      expect(JSON.parse(await readFile(join(root, "storage-pre-return.json"), "utf8"))).toEqual(
        cut,
      );
      await expect(retainBeforeReturn(root, cut, cap, relief.ref)).rejects.toThrow();
      const other = await mkdtemp(join(root, "unknown-"));
      await expect(
        retainBeforeReturn(other, cut, { ...cap, retain: () => undefined }, relief.ref),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("SR-01 direct writer link binding (unexecuted definitions)", () => {
  it("refuses wrapper, suffix, package mode, other source cwd and extra runtime preloads", () => {
    const root = "/prepared",
      direct = {
        executablePath: process.execPath,
        argsPrefix: ["/prepared/dist/index.js"],
        cwd: root,
      };
    expect(() => directWriterLaunch(root, undefined)).not.toThrow();
    expect(() => directWriterLaunch(root, direct)).not.toThrow();
    for (const cmd of [
      { ...direct, argsPrefix: ["/prepared/scripts/run-node.mjs"] },
      { ...direct, argsSuffix: ["test"] },
      { ...direct, usePackagedPlugins: true },
      { ...direct, cwd: "/other" },
    ])
      expect(() => directWriterLaunch(root, cmd)).toThrow();
    expect(() => directWriterLaunch(root, direct, ["other.mjs"])).toThrow();
  });
  it("distinguishes exact designated and finished bytes; designation and early close are not emission", async () => {
    const records: Parameters<Capture["retain"]>[0][] = [];
    const cap: Capture = {
      attempt: "test",
      nodeClock: "fixture",
      calibrations: [],
      retain: (r) => (records.push(r), "row:" + records.length),
    };
    const root = await mkdtemp(join(tmpdir(), "sr01-designation-"));
    try {
      const f = await designateWriterResponse(storageTurnInputs("test"), cap, root);
      expect(
        JSON.parse(await readFile(join(root, "storage-mock-response-designation.json"), "utf8")),
      ).toEqual({ json: f.json, sse: f.sse });
      expect(records.map((r) => r.kind)).toEqual(["mock-F-response-designation"]);
      expect(Object.isFrozen(f)).toBe(true);
      const em = { started: 0, finished: 0, refs: [] as string[], lost: false };
      class TransportDouble extends EventEmitter {
        statusCode = 0;
        writableFinished = false;
        actual = "";
        writeHead(s: number) {
          this.statusCode = s;
          return this;
        }
        end(payload: string) {
          this.actual = payload;
        }
      }
      const res = new TransportDouble();
      sendDesignated(res as unknown as ServerResponse, f, true, cap, em);
      expect(res.actual).toBe(f.sse);
      expect(em.finished).toBe(0);
      res.writableFinished = true;
      res.emit("finish");
      const completed = JSON.parse(
        res.actual.split("\n\n").filter(Boolean).at(-1)!.slice(6),
      ).response;
      expect(JSON.stringify(completed)).toBe(f.json);
      expect(completed.output[0].call_id + "|" + completed.output[0].id).toBe(f.fullCall);
      expect(records.at(-1)?.value).toMatchObject({
        digest: createHash("sha256").update(res.actual).digest("hex"),
        ordinal: 1,
      });
      expect(em).toMatchObject({ started: 1, finished: 1, lost: false });
      const other = new TransportDouble();
      sendDesignated(other as unknown as ServerResponse, f, false, cap, em);
      other.emit("close");
      expect(em).toMatchObject({ started: 2, finished: 1, lost: true });
      const otherDir = await mkdtemp(join(root, "missing-"));
      await expect(
        designateWriterResponse(
          storageTurnInputs("test"),
          { ...cap, retain: () => undefined },
          otherDir,
        ),
      ).rejects.toThrow("not retained");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("uses actual public terminal refs even without a public entry ID; wrong epoch, send or duplicate is not a join", () => {
    const e = {
      turn: "C" as const,
      session: "s",
      run: cw.key,
      epoch: cw.epoch,
      seq: 1,
      ref: "public-final",
      state: "final",
      answer: "ca",
      entry: null,
      sendRef: cw.ref,
    };
    expect(writerTurn("s", "C", cw, [e], "ca")).toEqual({
      session: "s",
      run: cw.run,
      sendRef: cw.ref,
      terminalRef: e.ref,
    });
    for (const rows of [
      [],
      [e, e],
      [{ ...e, epoch: e.epoch + 1 }],
      [{ ...e, run: "other" }],
      [{ ...e, session: "sibling" }],
      [{ ...e, sendRef: "unrelated" }],
      [{ ...e, ref: cw.ref }],
      [{ ...e, state: "error" }],
      [{ ...e, answer: "swapped" }],
    ])
      expect(() => writerTurn("s", "C", cw, rows, "ca")).toThrow();
    expect(() => writerTurn("s", "R", cw, [e], "ca")).toThrow();
  });
});

it("takes selectors from the real prefix; two locators never substitute for the raw R checkpoint digest", () => {
  const { digests } = storageTurnInputs("test");
  const selected = {
    attempt: "test",
    agent: "qa",
    physical: "s",
    key: scope.key,
    path: "/not-opened",
    mainFile: "1:2",
  };
  const wire = (["C", "F", "R"] as const).map((t) => ({
    turn: t,
    ref: "ref-" + t,
    rpc: "rpc-" + t,
    epoch: 1,
    key: "request-" + t,
  }));
  const sends = new Map(
    wire.map(
      (w) =>
        [
          w.ref,
          {
            ...st("wire", w.ref, 1),
            session: "s",
            run: w.key,
            rpc: w.rpc,
            requestKey: w.key,
            input: digests[w.turn].input,
          },
        ] as const,
    ),
  );
  const early = readPlanAtCut(selected, wire.slice(0, 1), sends, digests);
  expect(early.control?.rpc?.sourceRef).toBe("ref-C");
  expect(early.fault).toBeUndefined();
  expect(early.fresh).toBeUndefined();
  expect(() => readPlanAtCut(selected, wire, sends, digests)).toThrow();
  expect(() => readPlanAtCut(selected, wire, sends, digests, "snapshot:42")).toThrow();
  expect(
    readPlanAtCut(selected, wire, sends, digests, "a".repeat(64)).fresh?.rpc?.afterSnapshot,
  ).toBe("a".repeat(64));
});
it("rejects duplicate, skipped or crossed mounted sends before opening the reader", () => {
  const { digests } = storageTurnInputs("test");
  const selected = {
    attempt: "test",
    agent: "qa",
    physical: "s",
    key: scope.key,
    path: "/not-opened",
    mainFile: "1:2",
  };
  const w = { turn: "C" as const, ref: "send", epoch: 1, rpc: "rpc", key: "key" };
  const msg = {
    ...st("wire", "send", 1),
    session: "s",
    run: "key",
    rpc: "rpc",
    requestKey: "key",
    input: digests.C.input,
  };
  const bound = new Map([["send", msg]]);
  expect(() => readPlanAtCut(selected, [w, w], bound, digests)).toThrow();
  expect(() => readPlanAtCut(selected, [{ ...w, turn: "F" }], bound, digests)).toThrow();
  expect(() =>
    readPlanAtCut(selected, [w], new Map([["send", { ...msg, rpc: "other" }]]), digests),
  ).toThrow();
});

describe("closed answer COMMIT timing at the mounted-driver boundary", () => {
  function sample() {
    const { digests } = storageTurnInputs("test");
    const expected = (t: "C" | "F" | "R") => ({ ...digests[t], run: t, requestKey: t });
    const plan: StoragePlan = {
      attempt: "test",
      session: "s",
      store: "db",
      branch: "branch",
      anchor: "anchor",
      turns: { C: expected("C"), F: expected("F"), R: expected("R") },
      volume: "vol",
      fsid: "fs",
      kernelBuild: "test",
      traceFormatHash: "e".repeat(64),
      abi: "v6.12-space-info-flags",
      call: "call_1|fc_1",
      room: "qa",
      account: "default",
      nonce: "n",
    };
    const wire = (["C", "F", "R"] as const).map((turn) => ({
      turn,
      epoch: 2,
      rpc: "rpc-" + turn,
      key: turn,
      ref: "send-" + turn,
    }));
    const w: StorageWindow = { chat: {}, reads: {} };
    for (const x of wire)
      w.chat[x.turn] = {
        send: {
          ...st("wire", x.ref, 1),
          rpc: x.rpc,
          run: x.key,
          requestKey: x.key,
          session: "s",
          input: digests[x.turn].input,
        },
      };
    const observed = structuredClone(w.chat);
    const slot = (run: string) => ({
      ...st("writer", "native-" + run, 5),
      hi: 10,
      store: "db",
      session: "s",
      run,
      key: "entry-" + run,
    });
    const feed: Parameters<typeof bindAnswerTiming>[3] = {
      commits: { C: slot("C"), R: slot("R") },
      support: { C: ["native-C"], R: ["native-R"] },
      omissions: ["F:no qualifying assistant answer"],
    };
    return { w, observed, wire, feed, run: () => bindAnswerTiming(plan, w, observed, feed, wire) };
  }
  it("retains both bounds; no F final is not a C/R timing failure", () => {
    const x = sample();
    expect(x.run()).toEqual({ commits: x.feed.commits, missing: [] });
    expect(x.run().commits.R).toMatchObject({ ref: "native-R", lo: 5, hi: 10 });
  });
  it("does not certify an earlier F final when its COMMIT is missing", () => {
    const x = sample();
    x.w.priorViews = {
      F: [{ ...st("dom", "earlier", 2), session: "s", run: "F", state: "final" }],
    };
    expect(x.run().missing).toEqual(["F:answer commit timing unavailable"]);
    expect(x.run().commits.R).toBeDefined();
  });
  it("does not take a later duplicate request as corroboration", () => {
    const x = sample();
    x.wire.push({ ...x.wire[2], epoch: 3 });
    expect(x.run().commits.R).toBeUndefined();
  });
  it("rejects a replaced send reference at detach", () => {
    const x = sample();
    x.w.chat.C!.send!.ref = "other-send";
    expect(x.run().commits.C).toBeUndefined();
  });
  it("does not silently merge a competing producer", () => {
    const x = sample();
    x.w.commits = { R: x.feed.commits.R! };
    expect(x.run().commits.R).toBeUndefined();
    expect(x.run().missing).toContain("R:competing answer timing producer");
  });
  it("rejects crossed operation references and clocks with reversed intervals", () => {
    const x = sample();
    x.feed.commits.C!.run = "R";
    x.feed.commits.R!.hi = 4;
    expect(x.run().commits).toEqual({});
  });
  it("cannot reuse one retained native locator for two turns", () => {
    const x = sample();
    x.feed.commits.R!.ref = "native-C";
    x.feed.support.R = ["native-C"];
    expect(x.run().commits).toEqual({});
  });
  it("does not substitute an installation receipt for the native locator", () => {
    const x = sample();
    x.feed.support.C = ["install-C"];
    expect(x.run().commits.C).toBeUndefined();
  });
});

// These cases check correlation only, never physical activation or a product verdict.
describe("SR-01 live cut and post-relief retention", () => {
  const begin = st("controller", "armed", 1);
  const cut = {
    ...st("controller", "cut", 7),
    stopRef: stop.ref,
    releaseRef: "release",
    traceRef: begin.ref,
    exitRef: "sys-exit",
  };
  const exit = { ...st("controller", cut.exitRef, 6) };
  function saved() {
    const op = {
      enter: st("controller", "sys-enter", 5),
      exit,
      rc: -28,
      fd: 2,
      openRef: "open",
      fileIncarnation: "db",
      mount: "mount",
      fsid: "fs",
      task: {
        boot: "b",
        pidNs: "p",
        mountNs: "m",
        pid: 1,
        tid: 2,
        processBirth: "p1",
        taskBirth: "t2",
      },
      reservations: [],
    };
    return {
      cutRef: cut.ref,
      reliefRef: relief.ref,
      manifestRef: "manifest",
      external: {
        scope: {
          stamp: st("controller", "scope", 0),
          mainFile: "file",
          generation: 1,
          store: "db",
          fsid: "fs",
          volume: "v",
          mount: "mount",
          kernelBuild: "kernel",
          traceFormatHash: "format",
          abi: "v6.12-space-info-flags",
          clock: "test-clock",
          files: [],
        },
        trace: {
          begin,
          end: st("controller", "end", 10),
          complete: true,
          dropped: 0,
          quotaExcluded: true,
          operations: [op],
        },
      },
    };
  }
  it("accepts the observed live reference without a future writer report", () => {
    expect(validLiveCut(begin, stop, "release", cut)).toBe(true);
    expect(sameTraceCut(begin, cut, relief, saved())).toBe(true);
  });
  it("rejects arming only after the generator has stopped", () => {
    expect(validLiveCut({ ...begin, hi: stop.lo }, stop, "release", cut)).toBe(false);
  });
  it("cannot change the release or reuse another activation", () => {
    expect(validLiveCut(begin, stop, "other", cut)).toBe(false);
    expect(validLiveCut(begin, stop, "release", { ...cut, stopRef: "old" })).toBe(false);
  });
  it("requires a live cut strictly before relief", () => {
    expect(sameTraceCut(begin, { ...cut, hi: relief.lo }, relief, saved())).toBe(false);
  });
  it("cannot substitute another attempt or clock", () => {
    expect(validLiveCut(begin, stop, "release", { ...cut, attempt: "stale" })).toBe(false);
    expect(sameTraceCut(begin, cut, { ...relief, clock: "other" }, saved())).toBe(false);
  });
  it("cannot splice an unrelated trace into the retained cut", () => {
    const p = saved();
    p.external.trace.begin = { ...begin, ref: "elsewhere" };
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
  });
  it("does not use a late or duplicated syscall", () => {
    const p = saved(),
      op = p.external.trace.operations[0]!;
    op.exit = { ...exit, hi: cut.lo };
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
    op.exit = exit;
    p.external.trace.operations.push({ ...op });
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
  });
  it("rejects losses and incomplete streams", () => {
    const p = saved();
    p.external.trace.dropped = 1;
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
    p.external.trace.dropped = 0;
    p.external.trace.complete = false;
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
  });
  it("requires the retained syscall failure and exact relief receipt", () => {
    const p = saved();
    p.external.trace.operations[0]!.rc = 0;
    expect(sameTraceCut(begin, cut, relief, p)).toBe(false);
    expect(sameTraceCut(begin, cut, relief, { ...saved(), reliefRef: "other" })).toBe(false);
  });
});
