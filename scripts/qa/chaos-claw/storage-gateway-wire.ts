import type { Duplex } from "node:stream";

export type Frame = Record<string, unknown>;
const armReasons = new Set([
  "arm-state-or-input",
  "arm-no-writer",
  "arm-slot-cap",
  "arm-ledger-loss",
  "arm-ledger-closed",
  "arm-credit-outstanding",
  "arm-clock-invalid",
  "arm-drain-unconfirmed",
  "arm-work-deadline",
  "arm-boundary-changed",
  "arm-unpublished-slot",
  "arm-prefix-kind",
  "arm-route-missing",
  "arm-route-competing",
  "arm-route-operation",
  "arm-route-key",
  "arm-route-session",
  "arm-route-file",
  "arm-route-identity",
  "arm-source-competing",
  "arm-ready-mismatch",
  "arm-unclassified",
  "bootstrap-unavailable",
  "bootstrap-no-host-slot",
  "bootstrap-unclassified",
]);
export function knownAnswerRefusal(value: unknown): value is string {
  return typeof value === "string" && armReasons.has(value);
}
export type WireLoss =
  | "stream-error"
  | "stream-end"
  | "stream-close"
  | "frame-invalid"
  | "receive-rejected"
  | "write-failed"
  | "send-invalid";
export const record = (v: unknown): v is Frame => !!v && typeof v === "object" && !Array.isArray(v);
export const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_:-]{1,128}$/u.test(v);
export const digits = (v: unknown): v is string => typeof v === "string" && /^\d{1,20}$/u.test(v);
export const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
export const ref = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_:.#=@/\[\]-]{1,256}$/u.test(v);
export function must(ok: unknown): asserts ok {
  if (!ok) throw new Error("unqualified SR-01 writer link");
}
export const now = () => process.hrtime.bigint();
export function bounded<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void p.catch(() => {});
    return Promise.reject(new Error("SR-01 closed"));
  }
  return new Promise((yes, no) => {
    const abort = () => no(new Error("SR-01 closed"));
    signal.addEventListener("abort", abort, { once: true });
    p.then(yes, no).finally(() => signal.removeEventListener("abort", abort));
  });
}
export function defer<T>() {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
export function lifetime(end: string, stop: () => void) {
  must(digits(end));
  const left = BigInt(end) - now();
  must(left > 0n && left <= 2147483646000000n);
  const timer = setTimeout(stop, Number((left + 999999n) / 1000000n));
  timer.unref();
  return () => clearTimeout(timer);
}
// One local inherited socketpair, no pathname/port/address. JSON lines bounded in bytes AND count.
export function wire(
  stream: Duplex,
  attempt: string,
  receive: (m: Frame) => void,
  fail: (reason: WireLoss) => void,
) {
  let tail = Buffer.alloc(0),
    incoming = 0,
    outgoing = 0,
    dead = false;
  function bad(reason: WireLoss) {
    if (!dead) {
      dead = true;
      try {
        fail(reason);
      } finally {
        stream.destroy();
      }
    }
  }
  stream.once("error", () => bad("stream-error"));
  stream.once("end", () => bad("stream-end"));
  stream.once("close", () => bad("stream-close"));
  stream.on("data", (chunk: Buffer) => {
    try {
      must(!dead && Buffer.isBuffer(chunk) && chunk.length <= 65536);
      tail = Buffer.concat([tail, chunk]);
      for (let ix = tail.indexOf(10); ix >= 0; ix = tail.indexOf(10)) {
        must(ix > 0 && ix <= 8192 && ++incoming <= 96);
        const row: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(tail.subarray(0, ix)),
        );
        tail = tail.subarray(ix + 1);
        must(
          record(row) &&
            row.v === 1 &&
            row.attempt === attempt &&
            row.n === incoming &&
            id(row.kind),
        );
        try {
          receive(row);
        } catch {
          bad("receive-rejected");
          return;
        }
      }
      must(tail.length <= 8192);
    } catch {
      bad("frame-invalid");
    }
  });
  return {
    send(kind: string, x: Frame = {}) {
      try {
        must(!dead && ++outgoing <= 96);
        const b = Buffer.from(JSON.stringify({ ...x, v: 1, attempt, n: outgoing, kind }) + "\n");
        must(b.length <= 8193);
        return new Promise<void>((yes, no) =>
          stream.write(b, (e) => {
            if (e) {
              bad("write-failed");
              no(new Error("link write failed"));
            } else yes();
          }),
        );
      } catch (e) {
        bad("send-invalid");
        return Promise.reject(e);
      }
    },
    end() {
      dead = true;
      stream.end();
    },
    drop() {
      dead = true;
      stream.destroy();
    },
  };
}
