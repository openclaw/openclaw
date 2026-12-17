import { createHash } from "node:crypto";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { ServerPost } from "../../../extensions/qa-lab/src/storage-original-http.ts";
import { captureOriginalPost, type PostScope } from "./original-post-transport.ts";
import type { Capture } from "./storage-input-stamp.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const m = "3bb2b512-01ae-465d-996d-ba8257000001",
  epoch = "45b2b512-01ae-468d-994d-ba8257000002";
const bytes = JSON.stringify({ message: { id: m } }),
  hash = sha(bytes),
  n = Buffer.byteLength(bytes);
function observations() {
  const common = { v: 1, invocation: "ex", pid: 81, timerLo: 10, timerHi: 11, timeoutMs: 30_000 };
  return {
    server: {
      invocation: "ex",
      epoch,
      cursor: 2,
      m,
      activationDigest: sha("stop-ref"),
      acceptedAt: 16,
      firstAt: 15,
      lastAt: 25,
      status: 200,
      family: 4,
      local: 9012,
      remote: 40112,
      n,
      hash,
    } satisfies ServerPost,
    start: { ...common, kind: "start" },
    end: {
      ...common,
      kind: "response",
      firstAt: 12,
      headersAt: 30,
      finishedAt: 31,
      settledAt: 32,
      returned: true,
      family: 4,
      local: 40112,
      remote: 9012,
      status: 200,
      m,
      n,
      hash,
    },
    scope: {
      attempt: "ex",
      pid: 81,
      gatewayBirthRef: "birth",
      directSameNetnsRef: "direct-netns",
      captureCompleteRef: "clean-capture",
      serverClockErrorMs: 0.1,
      serverClockErrorRef: "clock",
    } satisfies PostScope,
    partial: false,
    second: false,
    bad: false,
    duplicateServer: false,
    early: false,
    foreignAcceptance: false,
    wrongActivation: false,
  };
}
type Obs = ReturnType<typeof observations>;
async function project(edit?: (o: Obs) => void) {
  const o = observations();
  edit?.(o);
  let seq = 0;
  const cap: Capture = {
    attempt: "ex",
    nodeClock: "server-clock",
    retain: () => `receipt:${++seq}`,
    calibrations: [
      {
        source: "original-post:ex:81",
        target: "server-clock",
        from: 0,
        until: 40_000,
        offsetMin: -0.2,
        offsetMax: 0.2,
        ref: "cal",
      },
    ],
  };
  const t = captureOriginalPost(cap, "nonce"),
    gateway = t.gateway(9012),
    pipe = new PassThrough();
  const acceptance = { observedAtMs: o.server.acceptedAt };
  gateway.attach(81, pipe);
  t.onServerPost(o.server, o.foreignAcceptance ? { ...acceptance } : acceptance);
  if (o.duplicateServer) t.onServerPost(o.server, acceptance);
  pipe.write(JSON.stringify(o.start) + "\n");
  if (!o.partial) pipe.write(JSON.stringify(o.end) + "\n");
  if (o.second) pipe.write(JSON.stringify(o.start) + "\n");
  if (o.bad) gateway.lost();
  const match = () =>
    t.match(o.scope, acceptance, m, epoch, 2, o.wrongActivation ? "other" : "stop-ref", {
      hash,
      n,
    });
  const early = o.early ? match() : undefined;
  const done = once(pipe, "end");
  pipe.end();
  await done;
  return early ?? match();
}
describe("SR-UI original HTTP connection evidence (synthetic record controls)", () => {
  it("joins reciprocal live endpoints and reports original request time remaining, not another 30s", async () => {
    const q = await project();
    expect(q.ok).toBe(true);
    if (q.ok) {
      expect(q.originalStatus).toBe(200);
      expect(q.rawSha256).toBe(hash);
      expect(q.remainingAtAcceptance[1]).toBeLessThan(30_000);
      expect(q.remainingAtAcceptance[0]).toBeGreaterThan(29_990);
    }
  });
  const invalid: [string, (o: Obs) => void][] = [
    ["same message on another TCP connection", (o) => o.end.local++],
    ["same tuple reused after server interval", (o) => (o.end.firstAt = 26)],
    ["clock uncertainty permits a gap", (o) => (o.end.firstAt = 24.99)],
    ["wrong actual 2xx", (o) => (o.end.status = 201)],
    ["different byte order/whitespace", (o) => (o.end.hash = sha(" " + bytes))],
    [
      "wrong expected response at both ends",
      (o) => {
        o.end.hash = o.server.hash = sha("different");
      },
    ],
    ["incomplete length", (o) => o.end.n--],
    ["wrong receiver message", (o) => (o.end.m = epoch)],
    ["early read before pipe EOF", (o) => (o.early = true)],
    ["only original start retained", (o) => (o.partial = true)],
    ["loss notified", (o) => (o.bad = true)],
    ["second client attempt", (o) => (o.second = true)],
    ["second matched server", (o) => (o.duplicateServer = true)],
    ["foreign capture owner", (o) => o.scope.pid++],
    ["unproved direct network namespace", (o) => (o.scope.directSameNetnsRef = "")],
    ["release for a different activation", (o) => (o.wrongActivation = true)],
    ["copied acceptance object", (o) => (o.foreignAcceptance = true)],
    ["aborted/rejected original request", (o) => (o.end.returned = false)],
    [
      "completed outside original deadline",
      (o) => {
        o.end.finishedAt = 30_012;
        o.end.settledAt = 30_013;
      },
    ],
  ];
  it.each(invalid)("%s cannot create busAck", async (_label, edit) =>
    expect((await project(edit)).ok).toBe(false),
  );
});
