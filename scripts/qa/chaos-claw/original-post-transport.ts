import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type {
  GatewayPostCapture,
  OnServerPost,
  ServerPost,
} from "../../../extensions/qa-lab/src/storage-original-http.ts";
import { observe, type Capture } from "./storage-input-stamp.ts";
import type { Stamp } from "./storage-outcome.ts";

type Point = { ref: string; stamp: Stamp };
type ClientStart = { kind: "start"; timerLo: number; timerHi: number; timeoutMs: number };
export type ClientEnd = {
  kind: "response";
  timerLo: number;
  timerHi: number;
  timeoutMs: number;
  firstAt: number;
  headersAt: number;
  finishedAt: number;
  settledAt: number;
  returned: boolean;
  family: number;
  local: number;
  remote: number;
  status: number;
  m: string | null;
  n: number;
  hash: string;
};
type Row = { start?: ClientStart; end?: ClientEnd; startRef?: string; endRef?: string };
export type PostScope = {
  attempt: string;
  pid: number;
  gatewayBirthRef: string;
  directSameNetnsRef: string;
  captureCompleteRef: string;
  serverClockErrorMs: number;
  serverClockErrorRef: string;
};
const goodId = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,96}$/u.test(v) && v.trim() === v;
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length === 36 &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const port = (v: unknown): v is number => num(v) && Number.isInteger(v) && v > 0 && v < 65536;
const sha = (v: unknown): v is string =>
  typeof v === "string" && v.length === 64 && /^[a-f0-9]{64}$/u.test(v);
const exact = (v: Record<string, unknown>, keys: string) =>
  Object.keys(v).sort().join(" ") === keys.split(" ").sort().join(" ");
const hashText = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

export function captureOriginalPost(cap: Capture, nonce: string) {
  if (!goodId(cap.attempt) || !goodId(nonce))
    throw new Error("Expected bounded synthetic selection");
  let lost = false,
    serverInvalid = false,
    eof = false,
    attached = false,
    pid = 0,
    serverPort = 0;
  const client: Row = {};
  let server: { record: ServerPost; acceptance: object; receipt: Point } | undefined;
  const lostCapture = () => {
    lost = true;
  };
  const clock = () => "original-post:" + cap.attempt + ":" + pid;
  const line = (text: string) => {
    try {
      const v = JSON.parse(text) as Record<string, unknown>;
      if (
        !v ||
        v.v !== 1 ||
        v.invocation !== cap.attempt ||
        v.pid !== pid ||
        v.timeoutMs !== 30_000 ||
        !num(v.timerLo) ||
        !num(v.timerHi) ||
        v.timerLo > v.timerHi
      )
        return lostCapture();
      const common = "v invocation pid kind timerLo timerHi timeoutMs";
      if (v.kind === "start" && exact(v, common) && !client.start) {
        const start: ClientStart = {
          kind: "start",
          timerLo: v.timerLo,
          timerHi: v.timerHi,
          timeoutMs: v.timeoutMs,
        };
        client.start = start;
        client.startRef = observe(
          cap,
          "original-client-start",
          "wire",
          { clock: clock(), lo: start.timerLo, hi: start.timerHi },
          { pid, ...start },
        )?.ref;
      } else if (
        v.kind === "response" &&
        client.start &&
        !client.end &&
        exact(
          v,
          common +
            " firstAt headersAt finishedAt settledAt returned family local remote status m n hash",
        ) &&
        v.timerLo === client.start.timerLo &&
        v.timerHi === client.start.timerHi &&
        num(v.firstAt) &&
        num(v.headersAt) &&
        num(v.finishedAt) &&
        v.timerHi <= v.firstAt &&
        v.firstAt < v.headersAt &&
        v.headersAt <= v.finishedAt &&
        num(v.settledAt) &&
        v.finishedAt <= v.settledAt &&
        v.settledAt < v.timerLo + 30_000 &&
        typeof v.returned === "boolean" &&
        (v.family === 4 || v.family === 6) &&
        port(v.local) &&
        v.remote === serverPort &&
        port(v.remote) &&
        num(v.status) &&
        Number.isSafeInteger(v.status) &&
        v.status >= 100 &&
        v.status <= 599 &&
        (v.m === null || uuid(v.m)) &&
        num(v.n) &&
        Number.isSafeInteger(v.n) &&
        v.n <= 16 * 1024 * 1024 &&
        sha(v.hash)
      ) {
        const end: ClientEnd = {
          kind: "response",
          timerLo: v.timerLo,
          timerHi: v.timerHi,
          timeoutMs: v.timeoutMs,
          firstAt: v.firstAt,
          headersAt: v.headersAt,
          finishedAt: v.finishedAt,
          settledAt: v.settledAt,
          returned: v.returned,
          family: v.family,
          local: v.local,
          remote: v.remote,
          status: v.status,
          m: v.m,
          n: v.n,
          hash: v.hash,
        };
        client.end = end;
        client.endRef = observe(
          cap,
          "original-client-complete",
          "wire",
          { clock: clock(), lo: end.headersAt, hi: end.finishedAt },
          { pid, ...end },
        )?.ref;
      } else lostCapture();
    } catch {
      lostCapture();
    }
  };
  const attach = (childPid: number, pipe: Readable) => {
    if (attached || !Number.isSafeInteger(childPid) || childPid <= 0) {
      lostCapture();
      pipe.resume();
      return;
    }
    attached = true;
    pid = childPid;
    let buf = "",
      total = 0;
    pipe.on("data", (chunk: Buffer) => {
      if (lost) return;
      total += chunk.length;
      if (total > 3072) return lostCapture();
      buf += chunk.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
      if (buf.length > 1024) lostCapture();
    });
    pipe.once("end", () => {
      eof = true;
      if (buf.length) lostCapture();
    });
    pipe.once("error", lostCapture);
    pipe.once("close", () => {
      if (!eof) lostCapture();
    });
  };
  const serverLoss = () => {
    serverInvalid = true;
    lostCapture();
  };
  const onServerPost: OnServerPost = (record, acceptance) => {
    try {
      if (
        !record ||
        !acceptance ||
        server ||
        !exact(
          record,
          "invocation epoch cursor m activationDigest acceptedAt family local remote firstAt lastAt status n hash",
        ) ||
        !port(record.local) ||
        !port(record.remote) ||
        !num(record.n) ||
        !Number.isSafeInteger(record.n) ||
        !num(record.firstAt) ||
        !num(record.lastAt) ||
        !num(record.acceptedAt) ||
        !num(record.status) ||
        !Number.isSafeInteger(record.status) ||
        !Number.isSafeInteger(record.cursor) ||
        record.cursor < 1 ||
        (record.family !== 4 && record.family !== 6) ||
        record.invocation !== cap.attempt ||
        !uuid(record.m) ||
        !uuid(record.epoch) ||
        !sha(record.hash) ||
        !sha(record.activationDigest)
      )
        return serverLoss();
      const stamp = observe(
        cap,
        "original-server-finish",
        "receiver",
        { clock: cap.nodeClock, lo: record.firstAt, hi: record.lastAt },
        record,
      );
      if (!stamp) return serverLoss();
      server = { record, acceptance, receipt: { ref: stamp.ref, stamp } };
    } catch {
      serverLoss();
    }
  };
  return {
    onServerPost,
    releasedServer(a: object, m: string, epoch: string, cursor: number, activation: string) {
      const s = server?.record;
      return !serverInvalid &&
        server &&
        s &&
        server.acceptance === a &&
        s.m === m &&
        s.epoch === epoch &&
        s.cursor === cursor &&
        s.activationDigest === hashText(activation)
        ? server.receipt.ref
        : undefined;
    },
    gateway(portNumber: number): GatewayPostCapture {
      if (serverPort || !port(portNumber)) throw new Error("Expected one actual bus port");
      serverPort = portNumber;
      return { port: serverPort, invocation: cap.attempt, nonce, attach, lost: lostCapture };
    },
    match(
      scope: PostScope,
      a: { observedAtMs: number },
      m: string,
      epoch: string,
      cursor: number,
      activationRef: string,
      expectedBytes: { hash: string; n: number },
    ) {
      const no = (missing: string) => ({
        ok: false as const,
        missing,
        observedStatus: client.end?.status,
        clientRef: client.endRef,
        serverRef: server?.receipt.ref,
      });
      const e = client.end,
        s = server?.record;
      if (lost || !eof || !attached || !client.startRef || !client.endRef || !e || !s || !server)
        return no("missing/invalid original pipe or server record");
      if (
        scope.attempt !== cap.attempt ||
        scope.pid !== pid ||
        !scope.gatewayBirthRef ||
        !scope.directSameNetnsRef ||
        !scope.captureCompleteRef ||
        !scope.serverClockErrorRef ||
        !num(scope.serverClockErrorMs)
      )
        return no("unverified source/namespace/clock");
      if (
        server.acceptance !== a ||
        s.acceptedAt !== a.observedAtMs ||
        s.m !== m ||
        s.epoch !== epoch ||
        s.cursor !== cursor ||
        s.activationDigest !== hashText(activationRef)
      )
        return no("not the original released hold");
      if (
        s.family !== e.family ||
        s.local !== e.remote ||
        s.remote !== e.local ||
        s.local !== serverPort
      )
        return no("socket endpoints do not invert");
      const cs = cap.calibrations.filter(
        (c) =>
          c.source === clock() &&
          c.target === cap.nodeClock &&
          c.ref &&
          num(c.from) &&
          num(c.until) &&
          c.from <= e.timerLo &&
          e.settledAt <= c.until &&
          Number.isFinite(c.offsetMin) &&
          Number.isFinite(c.offsetMax) &&
          c.offsetMin <= c.offsetMax,
      );
      if (cs.length !== 1) return no("no unique clock interval covering this client request");
      const cal = cs[0],
        err = scope.serverClockErrorMs;
      if (
        ![s.firstAt, s.acceptedAt, s.lastAt].every(num) ||
        s.firstAt > s.acceptedAt ||
        s.acceptedAt > s.lastAt ||
        Math.max(e.firstAt + cal.offsetMax, s.firstAt + err) >=
          Math.min(e.headersAt + cal.offsetMin, s.lastAt - err)
      )
        return no("same TCP connection not established: no guaranteed live-interval overlap");
      if (
        !e.returned ||
        e.status !== 200 ||
        s.status !== 200 ||
        e.m !== m ||
        e.hash !== s.hash ||
        e.n !== s.n ||
        e.hash !== expectedBytes.hash ||
        e.n !== expectedBytes.n
      )
        return no("original status, bytes or M differ");
      const remainingAtAcceptance = [
        e.timerLo + 30_000 + cal.offsetMin - (s.acceptedAt + err),
        e.timerHi + 30_000 + cal.offsetMax - (s.acceptedAt - err),
      ];
      if (remainingAtAcceptance[0] <= 0)
        return no("original request budget not established at acceptance");
      // Return receipt is dated at the client, not at retrospective join or stream EOF.
      const ack = observe(
        cap,
        "original-client-ack-bound",
        "wire",
        { clock: clock(), lo: e.headersAt, hi: e.settledAt },
        {
          clientRef: client.endRef,
          startRef: client.startRef,
          serverRef: server.receipt.ref,
          rawSha256: e.hash,
          size: e.n,
          originalStatus: e.status,
          scope,
          calibration: cal.ref,
          remainingAtAcceptance,
        },
      );
      if (!ack) return no("joined receipt not retained");
      return {
        ok: true as const,
        ack,
        serverRef: server.receipt.ref,
        clientRef: client.endRef,
        rawSha256: e.hash,
        originalStatus: e.status,
        messageId: m,
        remainingAtAcceptance,
      };
    },
  };
}
