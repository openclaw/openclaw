// UNEXECUTED. Projection and custody seam definitions only; not a Gateway, kernel or recovery claim.
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as fresh from "./storage-fresh-reader.js";
import {
  mapWriterFile,
  openStorageRecords,
  type RecordOwners,
  type RecordScope,
} from "./storage-records.js";

const sha = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const scope: RecordScope = {
  attempt: "trial",
  agent: "qa",
  key: "agent:qa:selected",
  physical: "S",
  path: "/not-opened-in-projection-test",
  mainFile: "0:1",
};
const turn = (key: string) => ({
  key,
  rpc: {
    id: "rpc-" + key,
    key,
    run: key,
    sourceRef: "wire:epoch1:" + key,
    session: "S",
    inputTextSha256: sha("in-" + key),
  },
  expectedAnswerTextSha256: sha("out-" + key),
});
const p = { ...scope, control: turn("C"), fault: turn("F") };
const baseApi: RecordOwners = {
  retention: (q) => ({
    evidence: "test-inventory:" + q.ino + ":" + q.point,
    query: { ...q },
    mainFsid: "src",
    sinkFsid: "dst",
    mainVolume: "a",
    sinkVolume: "b",
    mainDomain: "target",
    sinkDomain: "healthy",
  }),
  calibration: (q) => ({
    evidence: "test-only:cal",
    clock: q.source,
    lo: Number(q.loNs),
    hi: Number(q.hiNs),
  }),
  physical: (q) => ({
    evidence: "test-only:file-binding",
    ...q,
    store: "one-store",
    branch: "one-branch",
  }),
  emptyFile: async () => {
    throw new Error("not supplied");
  },
};
function emitter(hack?: (r: Record<string, unknown>[]) => void) {
  const original = sha("original"),
    appended = sha("with-run"),
    wire = sha("literal UTF8"),
    full = "call_test|fc_whole_item";
  const common = { attempt: "trial", session: "S", run: "F", call: full, receiver: "M" };
  const t = {
    kind: "tool-return",
    source: "host",
    seq: 0,
    monoNs: "10",
    ...common,
    digest: original,
    expectedAppendDigest: appended,
    storageForm: "add-run-id",
  };
  // Different JSON spelling is allowed for this consumer-unit input, and must change occurrenceRef.
  const raw = JSON.stringify(t).replace("{", "{ ");
  const ref = "sha256:" + sha(raw) + ":0";
  const h = {
    kind: "host-bind",
    source: "host",
    seq: 1,
    monoNs: "20",
    ...common,
    command: "W",
    event: "E",
    toolReturnRef: ref,
    returnDigest: original,
    appendDigest: appended,
    wireSha256: wire,
  };
  const d = { ...h, kind: "decoded", source: "worker", seq: 2, monoNs: "30", actor: 7, request: 9 };
  const g = {
    kind: "admitted",
    attempt: "trial",
    seq: 3,
    monoNs: "40",
    command: "W",
    event: "E",
    source: "worker",
    actor: 7,
    request: 9,
    transaction: "X",
    generation: "G",
    openedRole: "main",
    mainFile: "0:1",
  };
  const records: Record<string, unknown>[] = [t, h, d, g];
  hack?.(records);
  const bytes = Buffer.from(
    [raw, ...records.slice(1).map((r) => JSON.stringify(r))].join("\n") + "\n",
  );
  // mapWriterFile consumes an already-qualified upstream fixture; this is not proof of the v3 finish.
  return {
    file: { bytes, sha256: sha(bytes), finish: { bytes: bytes.length, transportComplete: true } },
    ref,
    original,
    appended,
    wire,
  };
}
it("uses the literal slot, both full-call observations, and an independent opened-file grant", () => {
  const { file, ref, original, appended, wire } = emitter();
  const v = mapWriterFile(p, file, baseApi);
  expect(v.window.toolReturn).toMatchObject({
    occurrenceRef: ref,
    digest: original,
    expectedAppendDigest: appended,
  });
  expect(v.window.append).toMatchObject({
    source: "host",
    store: "one-store",
    returnDigest: original,
    appendDigest: appended,
    wireSha256: wire,
  });
  expect(v.window.decodedAppend).toMatchObject({
    source: "worker",
    call: "call_test|fc_whole_item",
    eventId: "E",
    commandId: "W",
  });
  expect(v.window.decodedAppend).not.toHaveProperty("store");
  expect(v.window).not.toHaveProperty("ioLink");
  expect(v.window).not.toHaveProperty("rollback");
  expect(
    mapWriterFile(p, file, { ...baseApi, physical: () => undefined }).window.append,
  ).toBeUndefined();
  expect(
    mapWriterFile(
      p,
      emitter((r) => {
        r[2].call = "call_test|fc_other_item";
      }).file,
      baseApi,
    ).window.decodedAppend,
  ).toBeUndefined();
  expect(
    mapWriterFile(
      p,
      emitter((r) => {
        r[1].toolReturnRef = "sha256:" + sha("equal clone") + ":0";
      }).file,
      baseApi,
    ).window.append,
  ).toBeUndefined();
});
type D = Extract<fresh.ReadReceipt, { kind: "read" }>;
const absent = {
  key: null,
  inputKey: null,
  rpcId: null,
  sourceRef: null,
  run: null,
  afterSnapshot: null,
  inputs: [],
  answers: [],
  pending: [],
  inputObservation: "not-queried",
  answerObservation: "not-queried",
};
function turnRows(k: string, i: number) {
  return {
    key: k,
    inputKey: k + ":user",
    rpcId: "rpc-" + k,
    sourceRef: "wire:epoch1:" + k,
    run: k,
    afterSnapshot: null as string | null,
    inputObservation: "single",
    answerObservation: "single",
    pending: [],
    inputs: [
      {
        event: k + "-id",
        seq: i,
        onBranch: true,
        textDigest: sha("in-" + k),
        storedRun: k,
        matchesRpc: true,
      },
    ],
    answers: [
      {
        event: k + "-answer",
        seq: i + 1,
        onBranch: true,
        textDigest: sha("out-" + k),
        storedRun: k,
        matchesExpected: true,
      },
    ],
  };
}
function reading(phase: D["phase"], ticket?: string): D {
  const k = phase === "control" ? "C" : phase === "returned" ? "R" : "F",
    n = k === "C" ? 1 : k === "F" ? 10 : 20;
  const c = turnRows("C", 1),
    f = phase === "control" ? absent : turnRows("F", 4),
    r = phase === "returned" ? { ...turnRows("R", 8), afterSnapshot: ticket ?? null } : absent;
  const chain = [...c.inputs, ...c.answers, ...f.inputs, ...f.answers, ...r.inputs, ...r.answers];
  return {
    kind: "read",
    coverage: "observed",
    gaps: [],
    attempt: scope.attempt,
    request: "tx-" + n,
    connection: "conn-" + n,
    clock: "reader",
    begin: String(n),
    end: String(n + 1),
    phase,
    session: "S",
    sessionKey: scope.key,
    mainFile: scope.mainFile,
    leaf: chain.at(-1)!.event,
    lastSequence: chain.at(-1)!.seq,
    lineage: chain.map((x, i) => ({
      event: x.event,
      parent: i ? chain[i - 1].event : null,
      seq: x.seq,
      eventDigest: sha(x.event),
    })),
    census: [],
    custody: [],
    runFailures: [],
    control: c,
    fault: f,
    fresh: r,
    terminal: {
      status: "done",
      nodeStatus: "done",
      windowStatus: "done",
      entryJsonSha256: sha("observed-entry"),
      entryEnded: 7,
      ended: 7,
      lastRun: k,
      activeRun: null,
      matched: k === "F",
      controlMatched: k === "C",
      freshMatched: k === "R",
    },
    tool: null,
  };
}
async function withReceipts(body: (api: RecordOwners) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "sr01-normalizer-")),
    fds: FileHandle[] = [];
  try {
    await body({
      ...baseApi,
      emptyFile: async (label) => {
        const file = await open(join(dir, label), "wx+", 0o600);
        fds.push(file);
        const stat = await file.stat({ bigint: true });
        return { file, dev: String(stat.dev), ino: String(stat.ino) };
      },
    });
  } finally {
    await Promise.all(fds.map((f) => f.close()));
    await rm(dir, { recursive: true, force: true });
  }
}
it("releases R once from a retained matched snapshot; records control loss after R instead of manufacturing continuity", async () => {
  await withReceipts(async (api) => {
    const instance = openStorageRecords(scope, api, new AbortController().signal);
    const get = vi.spyOn(fresh, "captureFromWriterEvidence").mockImplementation((plan, phase) => {
      const r = reading(phase, plan.fresh?.rpc?.afterSnapshot);
      if (phase === "returned") {
        r.lineage = r.lineage.filter((x) => x.event !== "C-answer");
      }
      return { selection: "not-supplied", writerFileSha256: null, snapshot: r };
    });
    try {
      await instance.checkpoint("control", { ...scope, control: p.control });
      const br = await instance.checkpoint("preReturn", p);
      expect(br.preReturn?.snapshot).toMatch(/^[a-f0-9]{64}$/);
      const ticket = br.preReturn!;
      const accepted = await instance.withReturnGate(ticket, async (ref) => ({
        ...turn("R"),
        rpc: { ...turn("R").rpc, afterSnapshot: ref },
      }));
      await expect(instance.withReturnGate(ticket, async () => true)).rejects.toThrow();
      const out = await instance.checkpoint("final", { ...p, fresh: accepted });
      expect(out.history).toMatchObject({
        controlPrefixAfterReturn: false,
        freshRpcReferencesBeforeRead: true,
      });
      expect(out.window.reads.final?.complete).toBe(false);
      expect(
        out.window.reads.final?.rows.filter((x) => x.run === "F" && x.kind === "terminal-success"),
      ).toEqual([]);
    } finally {
      get.mockRestore();
    }
  });
});
it("projects actual fetched IDs and decoded digest, and does not upgrade a missing or off-branch result", async () => {
  await withReceipts(async (api) => {
    const r = reading("before-return"),
      returned = sha("pre-guard"),
      expected = sha("guarded"),
      stored = sha("actual-other-data");
    r.tool = {
      emitter: null,
      lookup: {
        command: "W",
        event: "E",
        call: "call_test|fc_expected",
        receiver: "expectedM",
        run: "F",
        toolReturnRef: "sha256:" + sha("return-slot") + ":0",
        returnDigest: returned,
        appendDigest: expected,
        expectedAppendDigest: expected,
        wireSha256: sha("original-wire"),
      },
      sameCallCount: 0,
      observation: "ambiguous-call",
      stored: [
        {
          seq: 6,
          identitySeq: 6,
          fetchSession: "S",
          identityEventId: "E",
          decodedEventId: "E",
          activeSession: "S",
          activeSeq: null,
          role: "toolResult",
          tool: "message",
          isError: false,
          storedRun: "F",
          storedCall: "call_test|fc_OTHER",
          storedReceiver: "differentM",
          storedEnvelopeDigest: stored,
          onBranch: false,
          matchesAppend: false,
          matchesIds: false,
        },
      ],
    };
    const get = vi
      .spyOn(fresh, "captureFromWriterEvidence")
      .mockReturnValue({ selection: "selected", writerFileSha256: sha("w"), snapshot: r });
    try {
      const instance = openStorageRecords(scope, api, new AbortController().signal);
      const data = (await instance.checkpoint("fault", p)).window.reads.fault;
      expect(data?.rows).toContainEqual({
        kind: "tool-result",
        key: "E",
        run: "F",
        call: "call_test|fc_OTHER",
        receiverId: "differentM",
        digest: stored,
      });
      expect(data?.resultRead).toMatchObject({
        kind: "decoded-message",
        tx: r.request,
        identitySeq: 6,
        eventSeq: 6,
        activeSeq: null,
      });
      expect(data?.lineage).not.toContain("E");
      r.tool.stored = [];
      r.tool.observation = "absent-at-snapshot";
      r.request = "tx-negative";
      const after = await instance.checkpoint("preReturn", p);
      expect(after.window.reads.preReturn?.resultRead).toMatchObject({
        kind: "absent",
        tx: "tx-negative",
      });
      expect(after.window).not.toHaveProperty("rollback");
    } finally {
      get.mockRestore();
    }
  });
});
it.each(["wrong-run", "wrong-ended", "same-volume", "same-fsid", "aborted"])(
  "never releases R when terminal/retention is %s",
  async (mode) => {
    await withReceipts(async (api) => {
      const controller = new AbortController();
      const r = reading("before-return");
      if (mode === "wrong-run") r.terminal.lastRun = "other";
      if (mode === "wrong-ended") r.terminal.entryEnded = 9;
      const a: RecordOwners = {
        ...api,
        retention: (q) => {
          const valid = baseApi.retention(q)!;
          return mode === "same-fsid" ? { ...valid, sinkFsid: valid.mainFsid } : valid;
        },
        emptyFile: async (label: Parameters<RecordOwners["emptyFile"]>[0]) => {
          const d = await api.emptyFile(label);
          if (mode === "aborted") controller.abort();
          if (mode === "same-volume") d.dev = scope.mainFile.split(":")[0];
          return d;
        },
      };
      const get = vi
        .spyOn(fresh, "captureFromWriterEvidence")
        .mockReturnValue({ selection: "not-supplied", writerFileSha256: null, snapshot: r });
      try {
        const instance = openStorageRecords(scope, a, controller.signal);
        const out = await instance.checkpoint("preReturn", p);
        expect(out.preReturn).toBeUndefined();
        let sent = false;
        await expect(
          instance.withReturnGate(
            {
              attempt: "trial",
              session: "S",
              faultRpc: "rpc-F",
              faultRun: "F",
              faultSendRef: "wire:epoch1:F",
              snapshot: sha("invented"),
            },
            async () => {
              sent = true;
            },
          ),
        ).rejects.toThrow();
        expect(sent).toBe(false);
      } finally {
        get.mockRestore();
      }
    });
  },
);

// Unexecuted. Exercise the real single-use return gate with the fixture's retained bytes.
// A missing F append is not a missing F terminal; no writer result is manufactured here.
it.each([
  "clean",
  "existing",
  "unreadable",
  "no-census",
  "pending",
  "changed",
  "lost-terminal",
  "old-key",
  "wrong-input",
] as const)("binds the mounted return to the exact before-return cut: %s", async (mode) => {
  await withReceipts(async (api) => {
    const s = reading("before-return");
    const input = sha("in-R");
    if (mode !== "no-census")
      s.returnInputs = [
        { seq: 1, digest: sha("in-C") },
        { seq: 4, digest: sha("in-F") },
        ...(mode === "existing" || mode === "unreadable"
          ? [{ seq: 6, digest: mode === "existing" ? input : null }]
          : []),
      ];
    if (mode === "pending")
      s.custody.push({
        run: "F",
        requestKey: "F",
        state: "queued",
        inputId: "P",
        pointer: null,
        inputDigest: input,
      });
    if (mode === "lost-terminal") s.terminal.matched = false;
    // Pre-R run failures have their own identity, even if no user row survived.
    if (mode === "old-key")
      s.runFailures.push({
        run: "R",
        key: "old",
        seq: 6,
        eventDigest: sha("old"),
        onBranch: false,
      });
    const get = vi.spyOn(fresh, "captureFromWriterEvidence").mockImplementation((plan, phase) => ({
      selection: "not-supplied",
      writerFileSha256: null,
      snapshot: phase === "before-return" ? s : reading(phase, plan.fresh?.rpc?.afterSnapshot),
    }));
    try {
      const instance = openStorageRecords(scope, api, new AbortController().signal);
      const before = await instance.checkpoint("preReturn", p);
      if (mode === "no-census" || mode === "unreadable" || mode === "lost-terminal") {
        expect(() => instance.prepareMountedReturn(input)).toThrow();
        return;
      }
      const cut = instance.prepareMountedReturn(input);
      const snapshot = structuredClone(before.window.reads.preReturn!);
      const lookup = cut.markerLookup;
      expect(lookup.tx).toBe(snapshot.tx);
      expect(lookup.count).toBe(mode === "pending" || mode === "existing" ? 1 : 0);
      if (mode === "changed") snapshot.tx = "different";
      let clicks = 0;
      const click = async (raw: string) => {
        clicks++;
        return raw;
      };
      const retain = { snapshot, markerLookup: lookup };
      if (mode === "existing" || mode === "pending" || mode === "changed") {
        await expect(cut.dispatch(retain, click)).rejects.toThrow();
        expect(clicks).toBe(0);
        return;
      }
      const observed = await cut.dispatch(retain, click);
      expect(observed).toBe(sha(JSON.stringify(s)));
      await expect(cut.dispatch(retain, click)).rejects.toThrow();
      expect(clicks).toBe(1);
      const result = await instance.checkpoint("final", {
        ...p,
        fresh: {
          ...turn("R"),
          rpc: {
            ...turn("R").rpc,
            inputTextSha256: mode === "wrong-input" ? sha("other") : input,
            afterSnapshot: observed,
          },
        },
      });
      if (mode === "old-key" || mode === "wrong-input") {
        expect(result.window.reads.final).toBeUndefined();
        expect(get).toHaveBeenCalledTimes(1);
      } else {
        expect(result.window.reads.final?.tx).toBe("tx-20");
        expect(result.dispatchEntry?.preReturnSha256).toBe(observed);
      }
    } finally {
      get.mockRestore();
    }
  });
});

it("a seal arriving during fault read retention applies only to a later cut", async () => {
  await withReceipts(async (api) => {
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const files = await api.emptyFile("control");
    const { file } = emitter();
    await files.file.writeFile(file.bytes);
    await files.file.sync();
    const seal = Buffer.from(
      JSON.stringify({
        format: "sr01-writer-finish-v3",
        attempt: scope.attempt,
        session: scope.physical,
        mainFile: scope.mainFile,
        dev: files.dev,
        ino: files.ino,
        transportComplete: true,
        bytes: file.bytes.length,
        sha256: file.sha256,
        admitted: "before",
        retained: "test-inventory:" + files.ino + ":retained",
      }),
    );
    const done = { descriptor: files, seal, retainedSealSha256: sha(seal) };
    const instance = openStorageRecords(
      scope,
      {
        ...api,
        async emptyFile(stage) {
          if (stage === "fault") {
            entered.resolve();
            await held.promise;
          }
          return api.emptyFile(stage);
        },
      },
      new AbortController().signal,
    );
    const selectors: (string | undefined)[] = [];
    const get = vi
      .spyOn(fresh, "captureFromWriterEvidence")
      .mockImplementation((_, phase, witness) => {
        selectors.push(witness?.sha256);
        return { selection: "not-supplied", writerFileSha256: null, snapshot: reading(phase) };
      });
    const pending = instance.checkpoint("fault", p);
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw Error("missed hold");
        }),
      ]);
      expect(await instance.attachFinishedWriter(p, done)).toBe(true);
      held.resolve();
      await pending;
      await instance.checkpoint("preReturn", p);
      expect(selectors).toEqual([undefined, file.sha256]);
      expect(await instance.attachFinishedWriter(p, done)).toBe(false);
    } finally {
      held.resolve();
      await pending;
      get.mockRestore();
    }
  });
});
