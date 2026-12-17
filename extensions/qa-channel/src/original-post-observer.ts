import { createHash } from "node:crypto";
import { write } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Socket } from "node:net";

const safe = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,96}$/u.test(v) && v.trim() === v;
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(v) &&
  v.length === 36;
const rec = (v: unknown) =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

// This descriptor is created only by the opted-in private QA Gateway owner. No request can set it.
export function originalPostObserver(
  url: URL,
  path: string,
  body: unknown,
  timeoutMs: number,
  publish: (bytes: Buffer, done: (ok: boolean) => void) => void = (bytes, done) => {
    write(3, bytes, 0, bytes.length, null, (err, n) => done(!err && n === bytes.length));
  },
) {
  try {
    const raw = process.env.OPENCLAW_QA_ORIGINAL_POST;
    if (
      !raw ||
      raw.length > 512 ||
      process.env.OPENCLAW_BUILD_PRIVATE_QA !== "1" ||
      path !== "/v1/outbound/message" ||
      url.protocol !== "http:" ||
      url.pathname !== path ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      timeoutMs !== 30_000
    )
      return;
    const cfg = rec(JSON.parse(raw)),
      b = rec(body);
    if (
      !cfg ||
      !b ||
      cfg.parentPid !== process.ppid ||
      !safe(cfg.invocation) ||
      !safe(cfg.nonce) ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      Number(url.port) !== cfg.port ||
      b.accountId !== "default" ||
      b.to !== "channel:qa-storage-" + cfg.invocation ||
      b.text !== cfg.nonce ||
      b.isError ||
      b.threadId ||
      (Array.isArray(b.attachments) && b.attachments.length) ||
      (Array.isArray(b.toolCalls) && b.toolCalls.length)
    )
      return;
    const prefix = { v: 1, invocation: cfg.invocation, pid: process.pid };
    let timerLo = 0,
      timerHi = 0,
      first: Socket | undefined,
      firstAt = 0,
      headersAt = 0;
    let family = 0,
      local = 0,
      remote = 0,
      pending: Record<string, unknown> | undefined;
    let bad = false,
      startWritten = false,
      closed = false,
      terminal = false,
      settlement: { returned: boolean; settledAt: number } | undefined;
    const emit = (fields: Record<string, unknown>, done: (ok: boolean) => void) => {
      try {
        const bytes = Buffer.from(JSON.stringify({ ...prefix, ...fields }) + "\n");
        if (bytes.length > 1024) {
          done(false);
          return;
        }
        publish(bytes, done);
      } catch {
        done(false);
      }
    };
    const flush = () => {
      if (!startWritten || terminal) return;
      if (bad) {
        terminal = true;
        emit({ kind: "invalid" }, () => {});
        return;
      }
      if (closed && pending && settlement) {
        terminal = true;
        emit({ ...pending, ...settlement }, (ok) => {
          if (!ok) bad = true;
        });
        pending = undefined;
      }
    };
    const invalid = () => {
      bad = true;
      flush();
    };
    return {
      timerStart() {
        timerLo = performance.now();
      },
      timerArmed() {
        timerHi = performance.now();
        emit({ kind: "start", timerLo, timerHi, timeoutMs }, (ok) => {
          startWritten = ok;
          if (!ok) bad = true;
          flush();
        });
      },
      request(req: ClientRequest) {
        try {
          req.once("close", () => {
            closed = true;
            flush();
          });
          req.once("finish", () => {
            try {
              const s = req.socket;
              if (
                !s ||
                req.reusedSocket ||
                s.destroyed ||
                s.connecting ||
                !s.localPort ||
                !s.remotePort ||
                s.localAddress !== s.remoteAddress ||
                !["127.0.0.1", "::1"].includes(s.localAddress ?? "")
              )
                return invalid();
              first = s;
              family = s.localAddress === "::1" ? 6 : 4;
              local = s.localPort;
              remote = s.remotePort;
              firstAt = performance.now();
            } catch {
              invalid();
            }
          });
          req.once("error", invalid);
        } catch {
          invalid();
        }
      },
      response(res: IncomingMessage) {
        try {
          res.once("error", invalid);
          res.once("aborted", invalid);
          const s = res.socket;
          if (
            !first ||
            first !== s ||
            s.destroyed ||
            s.connecting ||
            s.localPort !== local ||
            s.remotePort !== remote ||
            res.httpVersion !== "1.1"
          )
            return invalid();
          headersAt = performance.now();
        } catch {
          invalid();
        }
      },
      body(
        res: IncomingMessage,
        bytes: Buffer,
        parsed: unknown,
        signal: AbortSignal,
        finishedAt: number,
      ) {
        try {
          const message = rec(rec(parsed)?.message);
          if (
            bad ||
            !firstAt ||
            !headersAt ||
            signal.aborted ||
            res.aborted ||
            !res.complete ||
            !Number.isInteger(res.statusCode) ||
            finishedAt >= timerLo + timeoutMs
          )
            return invalid();
          // bytes is the SAME buffer read and parsed by postJson. Do not persist or serialize the body.
          pending = {
            kind: "response",
            timerLo,
            timerHi,
            timeoutMs,
            firstAt,
            headersAt,
            finishedAt,
            family,
            local,
            remote,
            status: res.statusCode,
            m: uuid(message?.id) ? message.id : null,
            n: bytes.length,
            hash: createHash("sha256").update(bytes).digest("hex"),
          };
        } catch {
          invalid();
        }
      },
      settled(returned: boolean, signal: AbortSignal) {
        try {
          const at = performance.now();
          if (bad || !pending || signal.aborted || at >= timerLo + timeoutMs) return invalid();
          settlement = { returned, settledAt: at };
          flush();
        } catch {
          invalid();
        }
      },
      invalid,
    };
  } catch {
    return undefined;
  }
}
