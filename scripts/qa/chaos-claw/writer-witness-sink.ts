import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import {
  SR01_HEADER,
  SR01_KEY,
  SR01_SLOTS,
  SR01_STRIDE,
  sr01CallId,
  sr01Read,
  sr01SubscribeHost,
  type SR01Bus,
  type SR01Plan,
} from "../../../src/infra/sqlite-append-witness.js";

type Receipt = Record<string, unknown>;
const common = ["kind", "attempt", "source", "seq", "monoNs"];
const fields: Readonly<Record<string, readonly string[]>> = {
  ready: [
    "role",
    "boot",
    "pidNs",
    "mountNs",
    "pid",
    "processBirth",
    "tid",
    "taskBirth",
    "nodeThreadId",
  ],
  "control-decoded": [
    "actor",
    "request",
    "session",
    "run",
    "command",
    "event",
    "answerDigest",
    "messageDigest",
  ],
  "control-admitted": ["actor", "request", "mainFile", "generation", "openedRole"],
  admitted: [
    "actor",
    "request",
    "mainFile",
    "generation",
    "openedRole",
    "command",
    "event",
    "transaction",
  ],
  "tool-return": ["session", "run", "call", "receiver", "digest", "storageForm"],
  "host-bind": [
    "session",
    "run",
    "call",
    "receiver",
    "event",
    "command",
    "returnDigest",
    "appendDigest",
    "wireSha256",
    "toolReturnRef",
  ],
  "host-return": [
    "session",
    "run",
    "call",
    "receiver",
    "event",
    "command",
    "returnDigest",
    "appendDigest",
    "wireSha256",
    "toolReturnRef",
    "outcome",
  ],
  "host-reconcile": ["command", "reply", "native", "outcome"],
  decoded: [
    "session",
    "run",
    "call",
    "receiver",
    "event",
    "command",
    "actor",
    "request",
    "returnDigest",
    "appendDigest",
    "wireSha256",
    "toolReturnRef",
    "optionalIdentityAtDecode",
  ],
  outer: ["command", "transaction"],
  "native-enter": ["command", "transaction", "op", "bracket"],
  "native-leave": ["command", "transaction", "op", "bracket", "result"],
  "outer-recovery": ["command", "transaction", "outcome"],
  "execute-end": ["command", "actor", "request"],
};
const codes = ["errcode", "sqliteCode", "sqliteExtendedCode", "errno", "code"];
function projected(bus: SR01Bus, i: number) {
  const r = sr01Read(bus, i);
  if (!r || typeof r.kind !== "string" || !Object.hasOwn(fields, r.kind))
    throw new Error("bad record");
  const keys = [...common, ...fields[r.kind]!];
  if (r.kind === "tool-return" && r.storageForm !== "unsupported") {
    if (r.storageForm !== "already-bound" && r.storageForm !== "add-run-id")
      throw new Error("unknown storage form");
    keys.push("expectedAppendDigest");
  }
  if (r.kind === "control-admitted" && Object.hasOwn(r, "controlSlot")) {
    if (
      !Number.isSafeInteger(r.controlSlot) ||
      Number(r.controlSlot) < 0 ||
      Number(r.controlSlot) >= i
    )
      throw new Error("invalid control slot");
    keys.push("controlSlot");
  }
  for (const field of [
    "answerDigest",
    "messageDigest",
    "digest",
    "expectedAppendDigest",
    "returnDigest",
    "appendDigest",
    "wireSha256",
  ]) {
    const value = r[field];
    if (keys.includes(field) && (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)))
      throw new Error("missing digest");
  }
  const opt = r.kind === "native-leave" ? codes : [];
  if (
    Object.keys(r).some((k) => !keys.includes(k) && !opt.includes(k)) ||
    keys.some((k) => !Object.hasOwn(r, k)) ||
    opt.some((k) => k in r && !Number.isSafeInteger(r[k])) ||
    Object.entries(r).some(([k, v]) =>
      k === "call"
        ? !sr01CallId(v) || v !== bus.plan.call
        : !(
            Number.isSafeInteger(v) ||
            (typeof v === "string" && v.length <= 128 && /^[a-zA-Z0-9_:\[\]-]+$/u.test(v))
          ),
    )
  ) {
    throw new Error("unexportable witness record");
  }
  return r;
}
// Check transport continuity only. These are not the oracle's physical or durable-state predicates.
function hasJoinedWriter(rows: Receipt[]) {
  const one = (kind: string) => {
    const xs = rows.filter((r) => r.kind === kind);
    return xs.length === 1 ? xs[0] : undefined;
  };
  const result = one("tool-return"),
    host = one("host-bind"),
    writer = one("decoded"),
    grant = one("admitted"),
    end = one("execute-end"),
    link = one("host-reconcile");
  if (!result || !host || !writer || !grant || !end || !link) return false;
  const ref =
    "sha256:" +
    createHash("sha256").update(JSON.stringify(result)).digest("hex") +
    ":" +
    result.seq;
  const same = (a: Receipt, b: Receipt, keys: string[]) => keys.every((k) => a[k] === b[k]);
  const earlier = (a: Receipt, b: Receipt) => Number(a.seq) < Number(b.seq);
  if (
    !same(result, host, ["source", "session", "run", "call", "receiver"]) ||
    result.storageForm === "unsupported" ||
    result.digest !== host.returnDigest ||
    result.expectedAppendDigest !== host.appendDigest ||
    (result.storageForm === "already-bound") !== (result.digest === host.appendDigest) ||
    host.toolReturnRef !== ref ||
    !same(host, writer, [
      "session",
      "run",
      "call",
      "receiver",
      "returnDigest",
      "appendDigest",
      "wireSha256",
      "toolReturnRef",
      "command",
      "event",
    ]) ||
    !same(writer, grant, ["source", "actor", "request", "command", "event"]) ||
    !same(writer, end, ["source", "actor", "request", "command"]) ||
    !same(link, host, ["source", "command"]) ||
    link.native === "unobserved" ||
    !earlier(result, host) ||
    !earlier(host, writer) ||
    !earlier(writer, grant) ||
    !earlier(grant, end) ||
    !earlier(end, link) ||
    grant.openedRole !== "main"
  )
    return false;
  const outer = rows.filter(
    (r) =>
      r.kind === "outer" &&
      same(r, grant, ["source", "command", "transaction"]) &&
      earlier(writer, r) &&
      earlier(r, grant),
  );
  if (outer.length !== 1) return false;
  const native = rows.filter(
    (r) => r.source === writer.source && r.command === writer.command && r.kind === "native-enter",
  );
  if (
    !native.length ||
    !native.every(
      (start) =>
        same(start, grant, ["source", "command", "transaction"]) &&
        earlier(grant, start) &&
        rows.filter(
          (r) =>
            r.kind === "native-leave" &&
            same(r, start, ["source", "command", "transaction", "bracket", "op"]) &&
            earlier(start, r) &&
            earlier(r, end),
        ).length === 1,
    )
  )
    return false;
  const warm = rows.filter(
    (r) =>
      r.kind === "control-admitted" &&
      same(r, grant, ["source", "actor", "mainFile", "generation", "openedRole"]) &&
      r.request !== grant.request &&
      earlier(r, host),
  );
  return (
    warm.some((r) =>
      rows.some(
        (x) =>
          x.kind === "ready" &&
          x.source === r.source &&
          (x.role === "thread" || x.role === "shared-host") &&
          earlier(x, r),
      ),
    ) &&
    rows.some(
      (r) =>
        r.kind === "host-return" &&
        same(r, host, [
          "command",
          "source",
          "toolReturnRef",
          "returnDigest",
          "appendDigest",
          "wireSha256",
        ]) &&
        earlier(link, r),
    )
  );
}
export async function armStorageWriterSink(input: {
  plan: SR01Plan;
  file: FileHandle;
  sink: { dev: string; ino: string };
  signal: AbortSignal;
}) {
  input.signal.throwIfAborted();
  if (getEnvironmentData(SR01_KEY) !== undefined)
    throw new Error("occupied QA writer subscription");
  const st = await input.file.stat({ bigint: true });
  if (
    !st.isFile() ||
    st.nlink !== 1n ||
    st.size !== 0n ||
    (st.mode & 0o077n) !== 0n ||
    st.dev.toString() !== input.sink.dev ||
    st.ino.toString() !== input.sink.ino ||
    st.dev.toString() === input.plan.mainFile.split(":")[0]
  )
    throw new Error("unqualified QA output descriptor");
  const { attempt, session, call, account, room, nonce, mainFile, controlAnswerDigest } =
    input.plan;
  const bus: SR01Bus = {
    plan: Object.freeze({
      attempt,
      session,
      call,
      account,
      room,
      nonce,
      mainFile,
      ...(controlAnswerDigest && { controlAnswerDigest }),
    }),
    data: new SharedArrayBuffer(SR01_HEADER * 4 + SR01_SLOTS * SR01_STRIDE),
  };
  input.signal.throwIfAborted();
  const m = new Int32Array(bus.data, 0, SR01_HEADER);
  const unsubscribe = sr01SubscribeHost(bus);
  try {
    setEnvironmentData(SR01_KEY, bus);
  } catch (error) {
    unsubscribe();
    throw error;
  }
  let stopped = false,
    failed = false,
    bytes = 0;
  const rows: Receipt[] = [];
  let active: Promise<void> | undefined;
  const flush = () => {
    if (active) return active;
    active = (async () => {
      const count = Math.min(Atomics.load(m, 0), SR01_SLOTS);
      while (!failed && rows.length < count && !input.signal.aborted) {
        if (!Atomics.load(m, 4 + rows.length)) break;
        const row = projected(bus, rows.length);
        const line = Buffer.from(JSON.stringify(row) + "\n");
        const n = await input.file.write(line, 0, line.length, bytes);
        if (n.bytesWritten !== line.length) throw new Error("short evidence write");
        bytes += n.bytesWritten;
        rows.push(row);
      }
    })()
      .catch(() => {
        failed = true;
        Atomics.store(m, 1, 1);
      })
      .finally(() => {
        active = undefined;
      });
    return active;
  };
  const timer = setInterval(() => {
    void flush();
  }, 15);
  timer.unref();
  const detach = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    Atomics.store(m, 2, 1);
    unsubscribe();
    setEnvironmentData(SR01_KEY, undefined);
    input.signal.removeEventListener("abort", abort);
  };
  const abort = () => {
    failed = true;
    Atomics.store(m, 1, 1);
    detach();
  };
  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted) abort();
  return {
    // The pre-existing control command must have reached the same endpoint + actor + generation.
    // No preload receipt, host-only subscriber or worker-thread integer is sufficient.
    readiness: () =>
      failed || stopped || Atomics.load(m, 1)
        ? []
        : rows
            .filter(
              (r) =>
                r.kind === "control-admitted" &&
                rows.some((x) => x.kind === "ready" && x.source === r.source),
            )
            .map((r) => {
              const d = Number.isSafeInteger(r.controlSlot)
                ? rows[Number(r.controlSlot)]
                : undefined;
              return {
                admission: { ...r },
                identity: { ...rows.find((x) => x.kind === "ready" && x.source === r.source) },
                decoded:
                  d?.kind === "control-decoded" &&
                  d.seq === r.controlSlot &&
                  d.source === r.source &&
                  d.actor === r.actor &&
                  d.request === r.request
                    ? { ...d }
                    : undefined,
              };
            }),
    async finish() {
      detach();
      const signal = input.signal;
      let onAbort = () => {};
      const expired = new Promise<false>((resolve) => {
        onAbort = () => resolve(false);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      const writing = (async () => {
        if (active) await active;
        await flush();
        if (failed || signal.aborted || Atomics.load(m, 1) || rows.length !== Atomics.load(m, 0))
          return false;
        await input.file.sync();
        return (
          !signal.aborted &&
          !Atomics.load(m, 1) &&
          rows.length === Atomics.load(m, 0) &&
          hasJoinedWriter(rows)
        );
      })().catch(() => false);
      try {
        return {
          transportComplete: await Promise.race([writing, expired]),
          bytes,
          settledIO: writing,
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
