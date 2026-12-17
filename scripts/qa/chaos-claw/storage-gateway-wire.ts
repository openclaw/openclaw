import type { Duplex } from "node:stream";

export type Frame = Record<string, unknown>;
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
  fail: () => void,
) {
  let tail = Buffer.alloc(0),
    incoming = 0,
    outgoing = 0,
    dead = false;
  function bad() {
    if (!dead) {
      dead = true;
      fail();
      stream.destroy();
    }
  }
  stream.once("error", bad);
  stream.once("end", bad);
  stream.once("close", bad);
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
        receive(row);
      }
      must(tail.length <= 8192);
    } catch {
      bad();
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
              bad();
              no(new Error("link write failed"));
            } else yes();
          }),
        );
      } catch (e) {
        bad();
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
