import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import type { LookupFn } from "openclaw/plugin-sdk/ssrf-runtime";
import { withFetchPreconnect, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginAppRegistration, pollAppRegistration, printQrCode } from "./app-registration.js";
import { readRequestBody, stripDispatcher, writeOversizedJson } from "./http.test-support.js";

const { renderQrTerminalMock } = vi.hoisted(() => ({
  renderQrTerminalMock: vi.fn(async () => "terminal-qr"),
}));

vi.mock("openclaw/plugin-sdk/media-runtime", () => ({
  renderQrTerminal: renderQrTerminalMock,
}));

type RegistrationFetchOptions = {
  fetchImpl: typeof fetch;
};

const fetchWithSsrFGuard = ssrfRuntime.fetchWithSsrFGuard;

function mockRegistrationFetch(options: RegistrationFetchOptions): void {
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation((params) =>
    fetchWithSsrFGuard({ ...params, lookupFn: hermeticPublicLookup, ...options }),
  );
}

const hermeticPublicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const pendingFetch = () =>
  withFetchPreconnect(vi.fn(async () => Response.json({ error: "authorization_pending" })));

async function withRegistrationServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (options: RegistrationFetchOptions) => Promise<void>,
) {
  return withServer(handler, async (origin) => {
    const realFetch = globalThis.fetch.bind(globalThis);
    const fetchImpl = withFetchPreconnect(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname === "accounts.feishu.cn" || url.hostname === "accounts.larksuite.com") {
        return await realFetch(
          new URL(`${url.pathname}${url.search}`, origin),
          stripDispatcher(init),
        );
      }
      return await realFetch(input, init);
    });
    const options = { fetchImpl };
    mockRegistrationFetch(options);
    return await run(options);
  });
}

const beginPayload = {
  device_code: "dev",
  verification_uri_complete: "https://accounts.feishu.cn/verify?x=1",
  user_code: "user",
  interval: 5,
  expire_in: 300,
};
const beginResult = { deviceCode: "dev", interval: 5, expireIn: 300 };
const pollParams = { deviceCode: "dev", interval: 30, expireIn: 600 };

function beginRegistrationJson(
  overrides: Record<string, unknown>,
  run: (options: RegistrationFetchOptions) => Promise<void>,
) {
  return withRegistrationServer((req, res) => {
    void readRequestBody(req).then((body) => {
      if (new URLSearchParams(body).get("action") !== "begin") {
        res.writeHead(400);
        res.end("unexpected action");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...beginPayload, ...overrides }));
    });
  }, run);
}

describe("Feishu app registration", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    renderQrTerminalMock.mockClear();
  });

  it("defaults unsafe begin polling lifetimes from provider responses", async () => {
    await beginRegistrationJson(
      {
        interval: Number.POSITIVE_INFINITY,
        expire_in: Number.POSITIVE_INFINITY,
      },
      async () => {
        await expect(beginAppRegistration("feishu")).resolves.toMatchObject({
          deviceCode: "dev",
          interval: 5,
          expireIn: 600,
        });
      },
    );
  });

  it("ends the registration poll at its monotonic deadline when the wall clock rewinds", async () => {
    vi.useFakeTimers();
    mockRegistrationFetch({ fetchImpl: pendingFetch() });
    const settled = vi.fn();
    const poll = pollAppRegistration({
      ...pollParams,
      interval: 90,
      expireIn: 30,
      cfg: { timeouts: { "plugin.feishu.app-registration": 60_000 } },
    }).then(settled, () => settled("rejected"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ssrfRuntime.fetchWithSsrFGuard).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 30_000 }),
    );
    vi.setSystemTime(Date.now() - 10 * 60_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "timeout" });
    await poll;
  });

  it("clamps unsafe poll sleeps from provider intervals", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const fetchImpl = withFetchPreconnect(
      vi.fn(async () => {
        throw new Error("transient");
      }),
    );

    mockRegistrationFetch({ fetchImpl });
    const poll = pollAppRegistration({ ...pollParams, interval: 10_000_000, expireIn: 10_000_000 });
    await vi.advanceTimersByTimeAsync(0);

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);

    await vi.runOnlyPendingTimersAsync();
    await expect(poll).resolves.toEqual({ status: "timeout" });
  });

  it("stops polling promptly when abortSignal fires during the poll interval", async () => {
    vi.useFakeTimers();
    const fetchImpl = pendingFetch();
    const controller = new AbortController();
    const settled = vi.fn();
    mockRegistrationFetch({ fetchImpl });
    const poll = pollAppRegistration({
      ...pollParams,
      abortSignal: controller.signal,
    }).then(settled);

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "timeout" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await vi.advanceTimersByTimeAsync(30_000);
      await poll;
    }
  });

  it("prints scan-to-create QR codes with compact terminal rendering", async () => {
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const url = "https://accounts.feishu.cn/verify?device_code=long-device-code";
    await printQrCode(url);
    expect(renderQrTerminalMock).toHaveBeenCalledWith(url, { small: true });
    expect(writeSpy).toHaveBeenCalledWith("terminal-qr\n");
  });

  it("times out registration POSTs when accounts never return headers", async () => {
    await withRegistrationServer(
      (_req, _res) => {},
      async () => {
        const started = Date.now();
        await expect(
          beginAppRegistration("feishu", { timeouts: { "plugin.feishu.app-registration": 80 } }),
        ).rejects.toMatchObject({
          name: "TimeoutError",
          message: "request timed out",
        });
        const elapsedMs = Date.now() - started;
        expect(elapsedMs).toBeGreaterThanOrEqual(60);
        expect(elapsedMs).toBeLessThan(2_000);
      },
    );
  });

  it("rejects Feishu API responses that exceed the 16 MiB JSON body cap", async () => {
    let clientClosed: Promise<void> | undefined;
    await withRegistrationServer(
      (_req, res) => {
        clientClosed = writeOversizedJson(
          res,
          16 * 1024 * 1024,
          '{"device_code":"dev","padding":"',
        );
      },
      async () => {
        await expect(beginAppRegistration("feishu")).rejects.toThrow(
          /feishu\.api: JSON response exceeds \d+ bytes/,
        );
        await expect(clientClosed).resolves.toBeUndefined();
      },
    );
  });

  it("sends bound reads through the real SSRF guard before local socket redirect", async () => {
    const fetchCalls: string[] = [];
    await beginRegistrationJson({}, async (options) => {
      const recordingFetch: typeof fetch = withFetchPreconnect(async (input, init) => {
        fetchCalls.push(input instanceof Request ? input.url : input.toString());
        return await options.fetchImpl(input, init);
      });

      mockRegistrationFetch({ ...options, fetchImpl: recordingFetch });
      await expect(beginAppRegistration("feishu")).resolves.toMatchObject(beginResult);
    });

    expect(fetchCalls).toEqual(["https://accounts.feishu.cn/oauth/v1/app/registration"]);
  });
});
