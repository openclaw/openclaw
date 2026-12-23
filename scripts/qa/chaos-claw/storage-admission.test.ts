// Source definitions only. Not an execution or physical fault entry point.
import { expect, it } from "vitest";
import {
  controlPath,
  projectPhases,
  storageAdmissionBranches,
  type RequestPhases,
} from "./storage-admission.ts";
type Args = Parameters<typeof storageAdmissionBranches>;
function example(): Args {
  const scope = { session: "s", attempt: "attempt", bootProcess: "gateway" };
  const turn = (run: string) => ({
    run,
    requestKey: run,
    input: run + "-input",
    answer: run + "-answer",
  });
  const plan: Args[0] = {
    attempt: scope.attempt,
    session: scope.session,
    store: "db",
    volume: "state",
    branch: "main",
    anchor: "start",
    fsid: "fs",
    kernelBuild: "kernel",
    traceFormatHash: "trace",
    call: "call|item",
    account: "qa",
    nonce: "synthetic",
    room: "qa",
    abi: "v6.12-space-info-flags",
    turns: { C: turn("C"), F: turn("F"), R: turn("R") },
  };
  const frame = {
    origin: "wire" as const,
    session: "s",
    attempt: "attempt",
    rpc: "rpc",
    run: "C",
    requestKey: "C",
    clock: "w",
  };
  const wire: Args[2] = {
    fields: {
      chat: {
        C: {
          send: { ...frame, ref: "send", input: "C-input", lo: 1, hi: 2 },
          ack: { ...frame, ref: "reply", rawStatus: "started", branch: "other", lo: 3, hi: 4 },
        },
      },
      priorViews: {},
      priorFrames: {},
    },
    joins: [],
    missing: ["C:admission branch from writer"],
    wireSendsByKey: { C: 1 },
    raw: [{ epoch: 1, rpc: "rpc", ref: "reply", reply: { ok: true, run: "C", status: "started" } }],
  };
  const samples: RequestPhases["samples"] = [
    { run: "C", name: "chat.send.response", seq: 17, startedAt: 10, endedAt: 14 },
    { run: "C", name: "chat.send.detail.persist.transcript", seq: 24, startedAt: 10, endedAt: 14 },
  ];
  return [plan, "gateway", wire, { scope, samples, lost: false }, "retained"];
}
it.each(["stage", "fresh-input"] as const)(
  "binds %s to the precise raw reply, not a commit",
  (branch) => {
    const args = example();
    if (branch === "stage")
      args[3].samples = [
        args[3].samples[0]!,
        { ...args[3].samples[1]!, name: "chat.send.detail.persist.stage" },
      ];
    expect(storageAdmissionBranches(...args)).toEqual([
      {
        branch,
        ownerRef: "retained#phase=24&response=17",
        session: "s",
        run: "C",
        key: "C",
        replyRef: "reply",
      },
    ]);
  },
);
const adverse: Record<string, (args: Args) => void> = {
  "request phase on error unwind": (a) => {
    a[2].raw[0]!.reply.ok = false;
  },
  "normalized only": (a) => {
    a[2].raw[0]!.reply.status = null;
  },
  "queue loss": (a) => {
    a[3].lost = true;
  },
  "repeated send": (a) => {
    a[2].wireSendsByKey.C = 2;
  },
  "wire gap": (a) => {
    a[2].missing.push("wire capture gap");
  },
  "different boot": (a) => {
    a[1] = "replacement";
  },
  "different session": (a) => {
    a[3].scope.session = "other";
  },
  "old occurrence": (a) => {
    a[3].samples[1]!.endedAt = 13;
  },
  "wrong request": (a) => {
    a[2].raw[0]!.rpc = "other";
  },
  "no response phase": (a) => {
    a[3].samples = a[3].samples.slice(1);
  },
  "both paths": (a) => {
    a[3].samples = [
      ...a[3].samples,
      { ...a[3].samples[1]!, seq: 25, name: "chat.send.detail.persist.stage" },
    ];
  },
};
for (const [name, change] of Object.entries(adverse)) {
  it("withholds branch: " + name, () => {
    const args = example();
    change(args);
    expect(storageAdmissionBranches(...args)).toEqual([]);
  });
}

it("binds only C before any F/R keys exist, not an unwind or duplicate request", () => {
  const capture = example()[3];
  const observations = capture.samples.map((s) => ({ ...s, stage: "request", session: "s" }));
  const phases = projectPhases(capture.scope, { observations, overflow: false, closed: false })!;
  const sent = {
    turn: "C",
    epoch: 1,
    rpc: "rpc",
    key: "C",
    run: "C",
    ref: "send",
    replyRef: "ack",
    replyRun: "C",
    replyOk: true,
    status: "started",
  };
  expect(controlPath("s", phases, "captured", [sent])).toMatchObject({
    branch: "fresh-input",
    replyRef: "ack",
  });
  expect(controlPath("s", phases, "captured", [sent, sent])).toBeUndefined();
  expect(controlPath("s", phases, "captured", [{ ...sent, replyOk: false }])).toBeUndefined();
  expect(controlPath("s", phases, "captured", [{ ...sent, replyRun: "other" }])).toBeUndefined();
  expect(controlPath("s", phases, "captured", [{ ...sent, status: undefined }])).toBeUndefined();
});
it("does not infer control coverage from dropped, reordered or foreign phase records", () => {
  const capture = example()[3];
  const rows = capture.samples.map((s) => ({ ...s, stage: "request", session: "s" }));
  for (const observations of [
    [...rows].reverse(),
    [...rows, ...rows],
    rows.map((x) => ({ ...x, session: "foreign" })),
  ]) {
    expect(
      projectPhases(capture.scope, { observations, overflow: false, closed: false }),
    ).toBeUndefined();
  }
  expect(
    projectPhases(capture.scope, { observations: rows, overflow: true, closed: true }),
  ).toBeUndefined();
});
