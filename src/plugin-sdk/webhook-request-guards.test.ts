import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import * as httpBody from "../infra/http-body.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import {
  captureGatewayRootWorkReleaseObserver,
  GatewayDrainingError,
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createMockServerResponse } from "../test-utils/mock-http-response.js";
import { createMockIncomingRequest } from "./test-helpers/mock-incoming-request.js";
import { resolveTimeoutMs, resolveWebhookPreAuthTimeoutMs } from "./time-runtime.js";
import { createFixedWindowRateLimiter } from "./webhook-memory-guards.js";
import {
  applyBasicWebhookRequestGuards,
  beginWebhookRequestPipelineOrReject,
  createWebhookInFlightLimiter,
  isJsonContentType,
  readWebhookBodyOrReject,
  readJsonWebhookBodyOrReject,
  runDetachedWebhookWork,
  WEBHOOK_BODY_READ_DEFAULTS,
} from "./webhook-request-guards.js";

function createMockRequest(params: {
  method?: string;
  headers?: Record<string, string>;
  chunks?: string[];
}): IncomingMessage {
  return Object.assign(createMockIncomingRequest(params.chunks ?? []), {
    method: params.method ?? "POST",
    headers: params.headers ?? {},
  });
}

async function readJsonBody(chunks: string[]) {
  const req = createMockRequest({ chunks });
  const res = createMockServerResponse();
  return {
    result: await readJsonWebhookBodyOrReject({
      req,
      res,
      maxBytes: 1024,
      emptyObjectOnEmpty: false,
    }),
    res,
  };
}

function pipeline(
  inFlightLimiter: ReturnType<typeof createWebhookInFlightLimiter>,
  res = createMockServerResponse(),
) {
  return beginWebhookRequestPipelineOrReject({
    req: createMockRequest({}),
    res,
    allowMethods: ["POST"],
    inFlightLimiter,
    inFlightKey: "ip:127.0.0.1",
  });
}

async function admitted(run: () => Promise<boolean>) {
  const { runWithGatewayHttpWorkAdmission } =
    await import("../gateway/server/http-work-admission.js");
  return runWithGatewayHttpWorkAdmission(
    new ServerResponse(new IncomingMessage(new Socket())),
    run,
  );
}

const postAckDelay = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 25);
  });

it("rejects missing media types", () => {
  expect(isJsonContentType(undefined)).toBe(false);
});

describe("applyBasicWebhookRequestGuards", () => {
  it.each([
    ["HTTP method", { method: "GET" }, { allowMethods: ["POST"] }, 405, "POST"],
    [
      "media type",
      { headers: { "content-type": "text/plain" } },
      { requireJsonContentType: true },
      415,
      undefined,
    ],
  ] as const)("rejects a disallowed %s", (_name, request, guards, statusCode, allow) => {
    const res = createMockServerResponse();
    expect(
      applyBasicWebhookRequestGuards({ req: createMockRequest(request), res, ...guards }),
    ).toBe(false);
    expect([res.statusCode, res.getHeader("allow")]).toEqual([statusCode, allow]);
  });

  it("enforces rate limits", () => {
    const limiter = createFixedWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxTrackedKeys: 10,
    });
    const res1 = createMockServerResponse();
    const res2 = createMockServerResponse();
    const guard = (res: typeof res1, nowMs: number) =>
      applyBasicWebhookRequestGuards({
        req: createMockRequest({}),
        res,
        rateLimiter: limiter,
        rateLimitKey: "k",
        nowMs,
      });
    expect(guard(res1, 1_000)).toBe(true);
    expect(guard(res2, 1_001)).toBe(false);
    expect(res2.statusCode).toBe(429);
  });
});

describe("readJsonWebhookBodyOrReject", () => {
  it.each([
    ["parsed", '{"ok":true}', { ok: true, value: { ok: true } }, 200, undefined],
    ["invalid", "{bad json", { ok: false }, 400, "Bad Request"],
  ] as const)("handles %s JSON bodies", async (_name, chunk, expected, statusCode, body) => {
    const { result, res } = await readJsonBody([chunk]);
    expect(result).toEqual(expected);
    expect([res.statusCode, res.body]).toEqual([statusCode, body]);
  });
});

it("keeps exported webhook defaults static when configured budgets differ", ({
  onTestFinished,
}) => {
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({
      "webhook.body.pre-auth": 12_000,
      "webhook.body.post-auth": 24_000,
      "webhook.body.response-first": 36_000,
    }),
  );
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  expect(WEBHOOK_BODY_READ_DEFAULTS).toEqual({
    preAuth: { maxBytes: 65_536, timeoutMs: 5_000 },
    postAuth: { maxBytes: 1_048_576, timeoutMs: 30_000 },
    postAuthResponseFirst: { maxBytes: 1_048_576, timeoutMs: 30_000, destroyOnLimit: false },
  });
  for (const profile of Object.values(WEBHOOK_BODY_READ_DEFAULTS)) {
    expect(Object.getOwnPropertyDescriptor(profile, "timeoutMs")).toHaveProperty("value");
  }
});

it.for([
  ["pre-auth", 12_000, 5_000, 5_000],
  ["pre-auth", 350, 5_000, 350],
  ["post-auth", 42_000, 30_000, 42_000],
  [undefined, 900, 30_000, 900],
] as const)(
  "keeps the %s SDK body deadline unless the caller opts in (host: %i ms)",
  async ([profile, configured, expected, inherited], { onTestFinished }) => {
    const timeouts = { [`webhook.body.${profile ?? "post-auth"}`]: configured };
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify(timeouts));
    onTestFinished(() => {
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
    });
    using raw = vi.spyOn(httpBody, "readRequestBodyWithLimit");
    using json = vi.spyOn(httpBody, "readJsonBodyWithLimit");
    const check = async (timeoutMs: number | undefined, deadline: number) => {
      const options = { profile, ...(timeoutMs !== undefined && { timeoutMs }) };
      expect(
        await readWebhookBodyOrReject({
          req: createMockRequest({ chunks: ["ok"] }),
          res: createMockServerResponse(),
          ...options,
        }),
      ).toEqual({ ok: true, value: "ok" });
      const rawTimeoutMs = raw.mock.lastCall?.[1].timeoutMs;
      expect(
        await readJsonWebhookBodyOrReject({
          req: createMockRequest({ chunks: ["{}"] }),
          res: createMockServerResponse(),
          ...options,
        }),
      ).toEqual({ ok: true, value: {} });
      expect([rawTimeoutMs, json.mock.lastCall?.[1].timeoutMs]).toEqual([deadline, deadline]);
    };
    const optIn = () =>
      profile === "pre-auth"
        ? resolveWebhookPreAuthTimeoutMs()
        : resolveTimeoutMs("webhook.body.post-auth", 30_000);
    await check(undefined, expected);
    await check(optIn(), inherited);
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    setRuntimeConfigSnapshot({ timeouts });
    await check(undefined, expected);
    await check(optIn(), inherited);
    await check(8_000, 8_000);
  },
);

it("returns raw webhook body contents", async () => {
  const result = await readWebhookBodyOrReject({
    req: createMockRequest({ chunks: ["plain text"] }),
    res: createMockServerResponse(),
  });
  expect(result).toEqual({ ok: true, value: "plain text" });
});

describe("beginWebhookRequestPipelineOrReject", () => {
  it.each([
    ["non-finite defaults", Number.NaN, Number.NaN, 8],
    ["explicit limits", 1, 10, 1],
  ] as const)("enforces and releases %s", (_name, maxInFlightPerKey, maxTrackedKeys, capacity) => {
    const limiter = createWebhookInFlightLimiter({ maxInFlightPerKey, maxTrackedKeys });
    const releases: Array<() => void> = [];
    try {
      for (let index = 0; index < capacity; index += 1) {
        const result = pipeline(limiter);
        expect(result.ok).toBe(true);
        if (result.ok) {
          releases.push(result.release);
        }
      }

      const overflowRes = createMockServerResponse();
      const overflow = pipeline(limiter, overflowRes);

      expect(overflow.ok).toBe(false);
      expect(overflowRes.statusCode).toBe(429);
      releases.shift()?.();
      const next = pipeline(limiter);
      expect(next.ok).toBe(true);
      if (next.ok) {
        releases.push(next.release);
      }
    } finally {
      for (const release of releases) {
        release();
      }
    }
  });
});

describe("runDetachedWebhookWork", () => {
  afterEach(resetGatewayWorkAdmission);
  it("defers the callback until the request handler can acknowledge", async () => {
    const order: string[] = [];
    const detached: Promise<void>[] = [];

    await admitted(async () => {
      detached.push(
        runDetachedWebhookWork(async () => {
          order.push("work");
        }),
      );
      order.push("ack");
      expect(order).toEqual(["ack"]);
      return true;
    });

    await Promise.all(detached);
    expect(order).toEqual(["ack", "work"]);
  });

  it.each([
    ["detached", "accepting", true],
    ["inherited", "accepting", false],
    ["detached", "suspended", true],
    ["detached", "restarting", false],
  ] as const)("owns %s post-ack cleanup while %s", async (kind, phase, allowed) => {
    const cleanupStarted = createDeferredCore();
    const execute = createDeferredCore();
    const released = createDeferredCore();
    const deliver = vi.fn(async () => 42);
    let continued: Promise<number> | undefined;
    try {
      await admitted(async () => {
        const run =
          kind === "detached" ? runDetachedWebhookWork : (work: () => Promise<number>) => work();
        continued = run(async () => {
          const observeRelease = expectDefined(
            captureGatewayRootWorkReleaseObserver(),
            "work root observer",
          );
          observeRelease(() => released.resolve());
          cleanupStarted.resolve();
          await execute.promise;
          return await enqueueCommandInLane(`${kind}-webhook-work-test`, deliver);
        });
        void continued.catch(() => {});
        return true;
      });
      await cleanupStarted.promise;
      expect(getActiveGatewayRootWorkCount()).toBe(kind === "detached" ? 1 : 0);
      expect(deliver).not.toHaveBeenCalled();
      if (phase === "suspended") {
        expect(tryBeginGatewaySuspendAdmission(() => {})).not.toBeNull();
        expect(tryBeginGatewayRootWorkAdmission("new-input")).toBeNull();
      } else if (phase === "restarting") {
        markGatewayRestartDraining();
      }
      execute.resolve();
      if (allowed) {
        await expect(continued).resolves.toBe(42);
        expect(deliver).toHaveBeenCalledOnce();
      } else {
        await expect(continued).rejects.toBeInstanceOf(GatewayDrainingError);
        expect(deliver).not.toHaveBeenCalled();
      }
      await released.promise;
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      execute.resolve();
      await Promise.allSettled([continued]);
    }
  });

  it("refuses a new detached callback when restart has closed admission", async () => {
    const work = vi.fn(async () => 42);
    markGatewayRestartDraining();
    await expect(runDetachedWebhookWork(work)).rejects.toBeInstanceOf(GatewayDrainingError);
    expect(work).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("keeps tracked work accepted after the caller's async work scope closes", async () => {
    const { AsyncWorkScope, captureAsyncWorkTracker } =
      await import("../shared/async-work-scope.js");

    const parentScope = new AsyncWorkScope();
    let detached: Promise<string> | undefined;
    await admitted(
      async () =>
        await parentScope.track(async () => {
          detached = runDetachedWebhookWork(async () => {
            const trackOwner = captureAsyncWorkTracker();
            await postAckDelay();
            return await trackOwner(async () => "tracked-after-close");
          });
          return true;
        }),
    );

    parentScope.beginClose();
    await parentScope.drain();
    await expect(detached).resolves.toBe("tracked-after-close");
  });
});
