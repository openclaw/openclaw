// @vitest-environment node
import { createHash } from "node:crypto";
import { fetch as fetchWithIntegrity } from "undici/index.js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { startGatewayProbe } from "../api/gateway-browser-socket.ts";
import {
  createFetchServiceWorker,
  offlineBootFixture,
  stallDownloads,
  type ServiceWorkerFetchRequest,
} from "./service-worker-cache.test-support.ts";

function legacyGatewayProbe(scope: string) {
  return {
    url: scope + "healthz",
    cache: "no-store",
    credentials: "same-origin",
    destination: "",
    headers: new Headers({ "X-OpenClaw-Reachability-Probe": "1" }),
    redirect: "error",
  } satisfies Partial<ServiceWorkerFetchRequest>;
}

describe("Control UI service worker HTTP recovery", () => {
  it("never reads cache policy, stores, or replays private, unversioned, or authenticated reads", async () => {
    const reads: Array<{
      scope?: string;
      route: string;
      cache?: RequestCache;
      headers?: Headers;
      liveProbe?: boolean;
    }> = [
      { scope: "https://control.example/", route: "healthz", cache: "no-store", liveProbe: true },
      ...["/", "/openclaw/"].flatMap((basePath) =>
        [
          "__openclaw__/assistant-media",
          "api/chat/media/outgoing/image",
          "rpc",
          "plugins/example/data",
          "avatar/main",
        ].map((route) => ({
          scope: `https://control.example${basePath}`,
          route: `${route}?mediaTicket=synthetic-ticket`,
        })),
      ),
      ...[
        "",
        "chat",
        "custom-theme.css",
        "fonts/custom.woff2",
        "assets/app-AbCd1234.js?token=synthetic",
        "fonts/custom.woff2?v=other-build&token=synthetic",
      ].map((route) => ({ route })),
      {
        route: "assets/app-AbCd1234.js",
        headers: new Headers({ Authorization: "Bearer synthetic" }),
      },
      {
        route: "assets/app-AbCd1234.js",
        headers: new Headers({ "X-OpenClaw-Gateway-Authorization": "Bearer synthetic" }),
      },
      {
        route: "fonts/custom.woff2?v=public-fixture",
        headers: new Headers({ Authorization: "Bearer synthetic" }),
      },
    ];
    for (const { scope, route, cache, headers, liveProbe } of reads) {
      const worker = createFetchServiceWorker(scope);
      const cachePolicy = vi.fn(() => cache ?? "default");
      const request = {
        url: `${worker.scope}${route}`,
        get cache() {
          return cachePolicy();
        },
        headers,
      };
      const payload = { ok: true, status: "live" };
      worker.cache.set(
        request.url,
        liveProbe ? Response.json(payload) : new Response("cached private response"),
      );
      worker.fetch.mockResolvedValueOnce(
        liveProbe ? Response.json(payload) : new Response("fresh private response"),
      );
      const fresh = await worker.dispatch(request);
      if (liveProbe) {
        expect(await fresh?.json()).toEqual(payload);
      } else {
        expect(await fresh?.text()).toBe("fresh private response");
      }
      expect(worker.cacheMatch).not.toHaveBeenCalled();
      expect(worker.cachePut).not.toHaveBeenCalled();
      worker.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      expect((await worker.dispatch(request))?.type).toBe("error");
      expect(worker.cacheMatch).not.toHaveBeenCalled();
      expect(worker.windowClients[0].postMessage).toHaveBeenCalledExactlyOnceWith(
        { type: "openclaw-http-request-failed" },
        [],
      );
      expect(worker.windowClients[1].postMessage).not.toHaveBeenCalled();
      expect(cachePolicy).not.toHaveBeenCalled();
    }
  });

  it.each([
    "assets/app-AbCd1234.js",
    "fonts/custom.woff2?v=public-fixture",
    "fonts/custom.woff2?v=previous-build",
  ])("bypasses every cached generation and new writes for no-store %s", async (route) => {
    const worker = createFetchServiceWorker();
    const url = worker.scope + route;
    for (const generation of [worker.cache, worker.priorCache, worker.olderCache]) {
      generation.set(worker.scope + "__offline_shell__", new Response("complete shell"));
      generation.set(url, new Response("cached asset"));
    }
    const cachePolicy = vi.fn(() => "no-store" as const);
    const request = {
      url,
      get cache() {
        return cachePolicy();
      },
    };
    worker.fetch.mockResolvedValueOnce(new Response("fresh asset"));
    expect(await (await worker.dispatch(request))?.text()).toBe("fresh asset");
    worker.fetch.mockRejectedValueOnce(new TypeError("offline"));
    expect((await worker.dispatch(request))?.type).toBe("error");
    expect(cachePolicy).toHaveBeenCalledTimes(2);
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    expect(worker.cacheMatch).not.toHaveBeenCalled();
    expect(worker.cachePut).not.toHaveBeenCalled();
    expect(worker.windowClients[0].postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "openclaw-http-request-failed" },
      [],
    );
    expect(worker.windowClients[1].postMessage).not.toHaveBeenCalled();
  });

  it("leaves only page-owned Gateway health checks to the browser", async () => {
    const worker = createFetchServiceWorker("https://control.example/");
    const probe = legacyGatewayProbe(worker.scope);
    probe.headers.set("X-OpenClaw-Reachability-Probe-Page", "1");
    worker.fetch.mockResolvedValue(new Response(null, { status: 401 }));
    expect(await worker.dispatch(probe)).toBeUndefined();
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.cacheMatch).not.toHaveBeenCalled();
    expect(worker.windowClients[0].postMessage).not.toHaveBeenCalled();
    for (const override of [
      { headers: new Headers() },
      { headers: legacyGatewayProbe(worker.scope).headers },
      {
        headers: new Headers({
          "X-OpenClaw-Reachability-Probe": "1",
          "X-OpenClaw-Reachability-Probe-Page": "other",
        }),
      },
      { cache: "default" },
      { redirect: "follow" },
      { credentials: "include" },
      { destination: "image" },
      { url: probe.url + "?extra" },
      { url: worker.scope + "other/healthz" },
    ] satisfies Partial<ServiceWorkerFetchRequest>[]) {
      expect((await worker.dispatch({ ...probe, ...override }))?.status).toBe(401);
    }
    expect(worker.windowClients[0].postMessage).toHaveBeenCalledOnce();
    const ownerOnly = {
      ...probe,
      headers: new Headers({ "X-OpenClaw-Reachability-Probe-Page": "1" }),
    };
    expect((await worker.dispatch(ownerOnly))?.status).toBe(401);
    expect(worker.windowClients[0].postMessage).toHaveBeenCalledTimes(2);
  });

  it("does not report expected reachability-probe failures to browser auth recovery", async () => {
    const worker = createFetchServiceWorker("https://control.example/");
    const request = {
      url: worker.scope + "healthz",
      cache: "no-store" as const,
      headers: new Headers({ "X-OpenClaw-Reachability-Probe": "1" }),
    };
    worker.fetch.mockRejectedValueOnce(new TypeError("offline"));
    expect((await worker.dispatch(request))?.type).toBe("error");
    worker.fetch.mockResolvedValueOnce(new Response("Sign in", { status: 401 }));
    expect((await worker.dispatch(request))?.status).toBe(401);
    expect(worker.windowClients[0].postMessage).not.toHaveBeenCalled();
    expect(worker.cachePut).not.toHaveBeenCalled();
  });

  it("serves prior public-asset versions only from complete previous caches without storing new responses", async () => {
    const worker = createFetchServiceWorker();
    const url = worker.scope + "fonts/custom.woff2?v=previous-build";
    worker.cache.set(url, new Response("wrong generation"));
    worker.fetch.mockResolvedValueOnce(new Response("network asset"));
    expect(await (await worker.dispatch({ url }))?.text()).toBe("network asset");
    expect(worker.cachePut).not.toHaveBeenCalled();
    worker.priorCache.set(worker.scope + "__offline_shell__", new Response("previous shell"));
    worker.priorCache.set(url, new Response("previous font"));
    worker.fetch.mockRejectedValue(new TypeError("offline"));
    expect(await (await worker.dispatch({ url }))?.text()).toBe("previous font");
    expect(worker.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { status: 401, route: "custom-theme.css?token=synthetic-secret", redirected: false },
    { status: 200, route: "assets/app-AbCd1234.js", redirected: true },
  ])(
    "returns $status/redirected=$redirected without caching or disclosing the URL",
    async ({ status, route, redirected }) => {
      const worker = createFetchServiceWorker();
      const response = new Response("Sign in", { status });
      if (redirected) {
        Object.defineProperty(response, "redirected", { value: true });
      }
      worker.fetch.mockResolvedValueOnce(response);
      expect(await worker.dispatch({ url: worker.scope + route })).toBe(response);
      expect(worker.cachePut).not.toHaveBeenCalled();
      if (status === 401) {
        expect(worker.windowClients[0].postMessage).toHaveBeenCalledExactlyOnceWith(
          { type: "openclaw-http-request-failed" },
          [],
        );
      } else {
        expect(worker.windowClients[0].postMessage).not.toHaveBeenCalled();
      }
      expect(worker.windowClients[1].postMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["https://control.example/", "assets/app-AbCd1234.js"],
    ["https://control.example/openclaw/", "assets/chat-AbCd1234.css"],
    ["https://control.example/", "assets/session-actions-AbCd1234.js"],
    ["https://control.example/openclaw/", "themes/custom.css?v=public-fixture"],
  ])("recovers a cached 404 for %s%s even in a new worker", async (scope, path) => {
    const worker = createFetchServiceWorker(scope, {
      clientUrl: scope + "logs?openclaw_mount_recovery=1",
      assets: path.startsWith("themes/") ? [{ ...offlineBootFixture.assets[1], path }] : undefined,
    });
    const url = scope + path;
    const request = { url, referrer: "", referrerPolicy: "no-referrer" } as const;
    worker.fetch
      .mockResolvedValueOnce(
        new Response("missing", {
          status: 404,
          headers: {
            "Cache-Control": "max-age=600",
            Vary: "Origin, Accept-Encoding, accept-encoding",
          },
        }),
      )
      .mockResolvedValueOnce(new Response("recovered"));

    expect(await (await worker.dispatch(request))?.text()).toBe("recovered");
    const original = worker.fetch.mock.calls[0]![0];
    expect(worker.fetch).toHaveBeenNthCalledWith(1, expect.objectContaining({ url }));
    expect(worker.fetch).toHaveBeenNthCalledWith(2, original, {
      cache: "reload",
      referrer: "",
      referrerPolicy: "no-referrer",
    });
    expect(await (await worker.dispatch(request))?.text()).toBe("recovered");
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    expect(worker.cachePut).toHaveBeenCalledOnce();
  });

  it("uses a private repair made outside the worker while the server is unavailable", async () => {
    const scope = "https://control.example/";
    const worker = createFetchServiceWorker(scope, {
      clientUrl: scope + "debug?openclaw_mount_recovery=1",
    });
    const url = scope + "assets/app-AbCd1234.js";
    worker.fetch
      .mockResolvedValueOnce(
        new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } }),
      )
      .mockImplementation(async (_, options) =>
        options
          ? new Response("offline", { status: 503 })
          : new Response("available", { headers: { "Cache-Control": "private, max-age=600" } }),
      );

    expect((await worker.dispatch({ url, clientId: "another-window" }))?.status).toBe(404);
    expect(await (await worker.dispatch({ url }))?.text()).toBe("available");
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    expect(worker.cachePut).not.toHaveBeenCalled();
  });

  it.each([
    { control: "private, no-STORE, max-age=600", vary: "Accept-Encoding" },
    { control: "public, NO-CACHE, max-age=600", vary: "Origin" },
    { control: "max-age=0, must-revalidate", vary: "Origin" },
    { control: "max-age=600", vary: "Origin", pragma: "no-cache" },
    { control: "max-age=600", vary: "*" },
    { control: "max-age=600", vary: "Accept-Encoding, Cookie" },
    { control: "max-age=600", vary: "Authorization" },
  ])(
    "returns a $control 404 with Vary: $vary on the first attempt",
    async ({ control, vary, pragma }) => {
      const scope = "https://control.example/";
      const worker = createFetchServiceWorker(scope, {
        clientUrl: scope + "debug?openclaw_mount_recovery=1",
      });
      const url = scope + "assets/app-AbCd1234.js";
      worker.fetch.mockImplementation(
        async () =>
          new Response("missing", {
            status: 404,
            headers: {
              "Cache-Control": control,
              Vary: vary,
              ...(pragma ? { Pragma: pragma } : {}),
            },
          }),
      );

      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await (await worker.dispatch({ url }))?.text()).toBe("missing");
      }
      expect(worker.fetch).toHaveBeenCalledTimes(2);
      expect(worker.fetch.mock.calls.every((call) => call.length === 1)).toBe(true);
      expect(worker.cachePut).not.toHaveBeenCalled();
    },
  );

  it.each([
    { control: 'max-age=600, proxy-note="warm, no-store, edge"', expires: "0", refresh: true },
    {
      control: String.raw`proxy-note="warm\", no-cache, edge", max-age="600"`,
      expires: "0",
      refresh: true,
    },
    { control: 'proxy-note="warm, max-age=600, edge"', expires: "0", refresh: false },
    {
      control: 'max-age=0, proxy-note="warm, stale-while-revalidate=600, edge"',
      expires: "0",
      refresh: false,
    },
    {
      control: String.raw`max-age=600, proxy-note="warm\\", no-store`,
      expires: "0",
      refresh: false,
    },
    { control: 'max-age=600, proxy-note="unterminated', expires: "0", refresh: false },
    { control: "max-age=0, stale-while-revalidate=600", expires: "0", refresh: true },
    { control: "max-age=600", expires: "0", refresh: true },
    { control: 'max-age=600, no-cache="X-Proxy-Trace"', expires: "0", refresh: true },
    { control: "no-cache, stale-while-revalidate=600", expires: "0", refresh: false },
    { control: "private", expires: "0", refresh: false },
    { control: "private", expires: "Thu, 01 Jan 1970 00:00:00 GMT", refresh: false },
    { control: "private", expires: "Thu, 31 Dec 2099 23:59:59 GMT", refresh: true },
  ])(
    "checks $control and Expires $expires before refreshing a missing script",
    async ({ control, expires, refresh }) => {
      const scope = "https://control.example/";
      const worker = createFetchServiceWorker(scope, {
        clientUrl: scope + "logs?openclaw_mount_recovery=1",
      });
      worker.fetch
        .mockResolvedValueOnce(
          new Response("missing", {
            status: 404,
            headers: { "Cache-Control": control, Expires: expires },
          }),
        )
        .mockResolvedValueOnce(new Response("recovered"));
      const result = await worker.dispatch({ url: scope + "assets/app-AbCd1234.js" });
      expect(await result?.text()).toBe(refresh ? "recovered" : "missing");
      expect(worker.fetch).toHaveBeenCalledTimes(refresh ? 2 : 1);
    },
  );

  it.each([
    ["00:00:00", "00:00:03", true],
    ["00:10:00", "00:10:00", false],
    ["00:00:00", "00:00:02", false],
  ] as const)(
    "checks Expires against lookup time and server time (%s to %s)",
    async (date, expires, refresh) => {
      const scope = "https://control.example/";
      const worker = createFetchServiceWorker(scope, {
        clientUrl: scope + "debug?openclaw_mount_recovery=1",
      });
      const httpDate = (time: string) => `Thu, 01 Jan 2026 ${time} GMT`;
      const start = Date.parse(httpDate("00:00:02"));
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        worker.fetch
          .mockImplementationOnce(async () => {
            clock.mockReturnValue(start + 1_001);
            return new Response("missing", {
              status: 404,
              headers: { Date: httpDate(date), Expires: httpDate(expires) },
            });
          })
          .mockResolvedValueOnce(new Response("recovered"));
        const result = await worker.dispatch({ url: scope + "assets/app-AbCd1234.js" });
        expect(await result?.text()).toBe(refresh ? "recovered" : "missing");
        expect(worker.fetch).toHaveBeenCalledTimes(refresh ? 2 : 1);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["offline", "missing", "unauthorized"])(
    "refreshes once and preserves the HTTP result when the server is %s",
    async (outcome) => {
      const scope = "https://control.example/";
      const worker = createFetchServiceWorker(scope, {
        clientUrl: scope + "debug?openclaw_mount_recovery=1",
      });
      const url = scope + "assets/app-AbCd1234.js";
      const first = new Response("cached", {
        status: 404,
        headers: { "Cache-Control": "max-age=600" },
      });
      worker.fetch.mockResolvedValueOnce(first);
      if (outcome === "offline") {
        worker.fetch.mockRejectedValueOnce(new TypeError("offline"));
      } else {
        worker.fetch.mockResolvedValueOnce(
          new Response("current", { status: outcome === "missing" ? 404 : 401 }),
        );
      }

      const result = await worker.dispatch({ url });
      expect(result?.status).toBe(outcome === "unauthorized" ? 401 : 404);
      expect(await result?.text()).toBe(outcome === "offline" ? "cached" : "current");
      expect(worker.fetch).toHaveBeenCalledTimes(2);
      expect(worker.windowClients[0].postMessage).toHaveBeenCalledTimes(
        outcome === "missing" ? 0 : 1,
      );
      expect(worker.cachePut).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["If-Modified-Since", "default"],
    ["If-None-Match", "default"],
    ["If-Unmodified-Since", "default"],
    ["If-Match", "default"],
    ["If-Range", "default"],
    ["If-None-Match", "no-cache"],
    ["If-Range", "no-cache"],
    ["Range", "default"],
  ] as const)(
    "keeps %s requests in %s mode separate from the browser's reusable copy",
    async (header, cache) => {
      const scope = "https://control.example/";
      const worker = createFetchServiceWorker(scope, {
        clientUrl: scope + "debug?openclaw_mount_recovery=1",
      });
      const url = scope + "assets/app-AbCd1234.js";
      const value =
        header === "Range"
          ? "bytes=0-4"
          : header.endsWith("Since")
            ? "Mon, 02 Nov 2026 12:00:00 GMT"
            : '"rev"';
      const conditional = { url, cache, headers: new Headers({ [header]: value }) };
      worker.fetch.mockImplementation(
        async () =>
          new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } }),
      );
      expect((await worker.dispatch(conditional))?.status).toBe(404);
      expect(worker.fetch).toHaveBeenCalledOnce();
      expect(worker.getClient).not.toHaveBeenCalled();

      worker.cache.set(url, new Response("saved"));
      const status = header === "Range" ? 206 : 304;
      worker.fetch.mockResolvedValueOnce(new Response(null, { status }));
      expect((await worker.dispatch(conditional))?.status).toBe(status);
      expect(await (await worker.dispatch({ url }))?.text()).toBe("saved");
    },
  );

  it("refreshes a versioned theme after a no-store download left the cached 404 in place", async () => {
    const scope = "https://control.example/openclaw/";
    const path = "themes/custom.css?v=public-fixture";
    const worker = createFetchServiceWorker(scope, {
      clientUrl: scope + "logs?openclaw_mount_recovery=1",
      assets: [{ ...offlineBootFixture.assets[1], path }],
    });
    const url = scope + path;
    const cached = () =>
      new Response("theme", { headers: { "Cache-Control": "private", Vary: "Cookie" } });
    worker.fetch
      .mockResolvedValueOnce(
        new Response("missing", {
          status: 404,
          headers: { "Cache-Control": "max-age=600", Vary: "Accept-Encoding, accept-encoding" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("temporary", { headers: { "Cache-Control": "no-store" } }),
      )
      .mockResolvedValueOnce(
        new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } }),
      )
      .mockResolvedValueOnce(cached())
      .mockImplementation(async (_, options) => (options ? Response.error() : cached()));

    expect((await worker.dispatch({ url, clientId: "another-window" }))?.status).toBe(404);
    expect(await (await worker.dispatch({ url, cache: "reload" }))?.text()).toBe("temporary");
    expect(await (await worker.dispatch({ url }))?.text()).toBe("theme");
    expect(await (await worker.dispatch({ url }))?.text()).toBe("theme");
    expect(worker.cachePut).not.toHaveBeenCalled();
  });

  it("preserves a private HTTP copy restored while another tab checks for recovery", async () => {
    const worker = createFetchServiceWorker("https://control.example/", {
      clientUrl: "https://control.example/debug?openclaw_mount_recovery=2",
    });
    const request = { url: worker.scope + "assets/app-AbCd1234.js" };
    const cached = () => new Response("available", { headers: { "Cache-Control": "private" } });
    worker.fetch
      .mockResolvedValueOnce(cached())
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(cached())
      .mockImplementation(async (_, options) => (options ? Response.error() : cached()));

    expect(await (await worker.dispatch(request))?.text()).toBe("available");
    expect((await worker.dispatch({ ...request, clientId: "another-window" }))?.status).toBe(404);
    const lookingUp = createDeferred();
    const resume = createDeferred();
    worker.getClient.mockImplementationOnce(async () => {
      lookingUp.resolve();
      await resume.promise;
      return worker.windowClients[0];
    });
    const waiting = worker.dispatch(request);
    await lookingUp.promise;
    const reloaded = await worker.dispatch({
      ...request,
      clientId: "another-window",
      cache: "reload",
    });
    resume.resolve();
    expect(await reloaded?.text()).toBe("available");
    expect(await (await waiting)?.text()).toBe("available");
    expect(worker.fetch).toHaveBeenCalledTimes(4);
    expect(worker.fetch.mock.calls.every((call) => call.length === 1)).toBe(true);
    expect(worker.cachePut).not.toHaveBeenCalled();
  });

  it.each([
    { policy: "private", vary: "Accept-Encoding", repaired: true },
    { policy: "private", vary: "Accept-Encoding, Cookie", repaired: true },
    { policy: "private", vary: "*", repaired: false },
    { policy: "no-store", vary: "Accept-Encoding", repaired: false },
  ])(
    "handles a $policy background download with Vary: $vary after a miss",
    async ({ policy, vary, repaired }) => {
      vi.useFakeTimers();
      try {
        const scope = "https://control.example/openclaw/";
        const worker = createFetchServiceWorker(scope, {
          clientUrl: scope + "logs?openclaw_mount_recovery=1",
        });
        const asset = offlineBootFixture.deferredAssets[0]!;
        const url = scope + asset.path;
        worker.fetch.mockImplementation(async () => new Response("build asset"));
        await worker.install();
        worker.fetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
        expect((await worker.dispatch({ url, clientId: "another-window" }))?.status).toBe(404);

        const cached = () =>
          new Response("build asset", { headers: { "Cache-Control": policy, Vary: vary } });
        worker.fetch.mockImplementation(async () => cached());
        const background = worker.probe({ saveData: false });
        await vi.runAllTimersAsync();
        await background;
        expect(worker.fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({ integrity: asset.integrity }),
        );
        expect(worker.cache.has(url)).toBe(false);

        worker.fetch.mockImplementation(async (_, options) => {
          if (options?.cache === "reload") {
            return repaired ? Response.error() : new Response("downloaded");
          }
          return repaired
            ? cached()
            : new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } });
        });
        expect(await (await worker.dispatch({ url }))?.text()).toBe(
          repaired ? "build asset" : "downloaded",
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("respects explicit cache modes and skips private and unrelated reads during recovery", async () => {
    const worker = createFetchServiceWorker("https://control.example/", {
      clientUrl: "https://control.example/debug?openclaw_mount_recovery=2",
    });
    const url = worker.scope + "assets/app-AbCd1234.js";
    const requests: Partial<ServiceWorkerFetchRequest>[] = [
      { url, cache: "force-cache" },
      { url, cache: "only-if-cached" },
      { url, cache: "reload" },
      { url, cache: "no-cache" },
      { url, cache: "no-store" },
      { url, headers: new Headers({ Authorization: "Bearer synthetic" }) },
      { url, headers: new Headers({ "X-OpenClaw-Gateway-Authorization": "synthetic" }) },
      { url: url + "?version=next" },
      { url: worker.scope + "themes/custom.css?v=old" },
      { url: worker.scope + "themes/custom.css?v=public-fixture&other=1" },
      { url: worker.scope + "themes/custom.css" },
      { url: worker.scope + "assets/app.js" },
      { url: worker.scope + "assets/logo-AbCd1234.png" },
      { url: worker.scope + "assets/unknown-AbCd1234.js" },
    ];
    worker.fetch.mockImplementation(
      async () =>
        new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } }),
    );
    for (const request of requests) {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await worker.dispatch(request))?.status).toBe(404);
      }
    }
    expect(worker.fetch).toHaveBeenCalledTimes(2 * requests.length);
    expect(worker.fetch.mock.calls.every((call) => call.length === 1)).toBe(true);
  });

  it.each(["missing", "rejected"])(
    "keeps the original 404 on a %s window lookup",
    async (lookup) => {
      const worker = createFetchServiceWorker();
      const url = worker.scope + "assets/chat-AbCd1234.css";
      worker.fetch.mockResolvedValueOnce(
        new Response("missing", { status: 404, headers: { "Cache-Control": "max-age=600" } }),
      );
      if (lookup === "rejected") {
        worker.getClient.mockRejectedValueOnce(new Error("Lookup failed"));
      }

      expect(await (await worker.dispatch({ url, clientId: "closed-window" }))?.text()).toBe(
        "missing",
      );
      expect(worker.getClient).toHaveBeenCalledExactlyOnceWith("closed-window");
      expect(worker.fetch).toHaveBeenCalledOnce();
    },
  );

  it.each(["assets/app-AbCd1234.js", "fonts/custom.woff2?v=public-fixture"])(
    "serves %s without a second network request and fails offline without a copy",
    async (route) => {
      const worker = createFetchServiceWorker();
      const url = `${worker.scope}${route}`;
      worker.fetch
        .mockResolvedValueOnce(new Response("offline asset"))
        .mockRejectedValue(new TypeError("Offline"));

      expect(await (await worker.dispatch({ url }))?.text()).toBe("offline asset");
      expect(await (await worker.dispatch({ url }))?.text()).toBe("offline asset");
      expect(worker.windowClients[0].postMessage).not.toHaveBeenCalled();
      expect(worker.fetch).toHaveBeenCalledOnce();

      worker.cache.clear();
      expect((await worker.dispatch({ url }))?.type).toBe("error");
    },
  );

  it.each<{ name: string; online: boolean; requests: Partial<ServiceWorkerFetchRequest>[] }>([
    {
      name: "foreign scopes and out-of-contract request types",
      online: true,
      requests: [
        { method: "HEAD" },
        { method: "POST" },
        { mode: "navigate" },
        { url: "https://outside.example/openclaw/image.png" },
        { url: "https://control.example/openclaw-other/image.png" },
      ],
    },
    {
      name: "offline navigation outside app routes",
      online: false,
      requests: [
        "api/chat",
        "healthz",
        "approve/request",
        "ask/request",
        "focus/session",
        "__openclaw__/assistant-media",
        "__openclaw__/download/file",
        "plugins/example/chat",
        "plugins/example",
        "assets/app-AbCd1234.js",
        "avatar/main",
        "rpc",
        "login",
        "new/other",
        "chatty",
      ].map((route) => ({ url: `https://control.example/openclaw/${route}`, mode: "navigate" })),
    },
  ])("leaves $name to the browser", async ({ online, requests }) => {
    const worker = createFetchServiceWorker(undefined, { online });
    worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
    worker.fetch.mockResolvedValue(
      new Response("Sign in", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="synthetic"' },
      }),
    );
    for (const request of requests) {
      expect(await worker.dispatch(request)).toBeUndefined();
    }
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.cacheMatch).not.toHaveBeenCalled();
    expect(worker.getClient).not.toHaveBeenCalled();
  });

  it.each([
    { clientId: "" },
    { clientId: "closed-window" },
    { clientUrl: "https://outside.example/openclaw/chat" },
    { clientUrl: "https://control.example/openclaw-other/chat" },
    { clientType: "worker" },
  ])("does not notify an unrelated or absent window: %j", async (options) => {
    const worker = createFetchServiceWorker(undefined, options);
    worker.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    expect((await worker.dispatch({ clientId: options.clientId }))?.type).toBe("error");
    expect(worker.windowClients[0].postMessage).not.toHaveBeenCalled();
    expect(worker.windowClients[1].postMessage).not.toHaveBeenCalled();
  });
});

describe("Control UI offline app shell", () => {
  it.each(["activating", "activated"] as const)(
    "does not ask again once the worker is %s",
    async (state) => {
      vi.useFakeTimers();
      try {
        const worker = createFetchServiceWorker();
        worker.fetch.mockImplementation(async () => new Response("build asset"));
        await worker.install();
        worker.setState("installed");
        await vi.advanceTimersByTimeAsync(500);
        worker.setState(state);
        await vi.runAllTimersAsync();
        expect(worker.skipWaiting).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("asks once more to activate after the page has been quiet for a second", async () => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.install();
      expect(worker.skipWaiting).toHaveBeenCalledOnce();
      worker.foregroundActivity(true);
      worker.setState("installed");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(worker.skipWaiting).toHaveBeenCalledOnce();
      worker.foregroundActivity(false);
      await vi.advanceTimersByTimeAsync(999);
      expect(worker.skipWaiting).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      expect(worker.skipWaiting).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prepares untouched lazy modules only after the shell and idle, with four downloads at most", async () => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.install();
      expect(worker.fetch).toHaveBeenCalledTimes(offlineBootFixture.assets.length);
      const downloads: Array<ReturnType<typeof createDeferred<Response>>> = [];
      worker.fetch.mockImplementation(() => {
        expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(true);
        const download = createDeferred<Response>();
        downloads.push(download);
        return download.promise;
      });
      const preparation = worker.probe({ saveData: false });
      await vi.advanceTimersByTimeAsync(999);
      expect(downloads).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(downloads).toHaveLength(4);
      for (const download of downloads) {
        download.resolve(new Response("build asset"));
      }
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await vi.runAllTimersAsync();
      await preparation;
      worker.setOnline(false);
      worker.fetch.mockRejectedValue(new TypeError("offline"));
      for (const asset of offlineBootFixture.deferredAssets) {
        expect(await (await worker.dispatch({ url: worker.scope + asset.path }))?.text()).toBe(
          "build asset",
        );
      }
      expect(worker.fetch).toHaveBeenCalledTimes(
        offlineBootFixture.assets.length + offlineBootFixture.deferredAssets.length + 1,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ saveData: true }, { effectiveType: "slow-2g" }, { effectiveType: "2g" }])(
    "records an intentional deferred skip for %j without changing boot preparation",
    async (network) => {
      const worker = createFetchServiceWorker();
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.probe(network);
      expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(true);
      expect(worker.fetch).toHaveBeenCalledTimes(offlineBootFixture.assets.length);
      expect(worker.info).toHaveBeenCalledWith(
        expect.stringContaining("skipped"),
        network.saveData ? "save-data" : "slow-connection",
      );
    },
  );

  it("does not download deferred assets without a complete shell", async () => {
    const worker = createFetchServiceWorker();
    worker.fetch.mockRejectedValue(new TypeError("offline"));
    await worker.probe({ saveData: false });
    expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(false);
    expect(worker.fetch.mock.calls.map(([url]) => url)).toEqual(
      offlineBootFixture.assets.map((asset) => worker.scope + asset.path),
    );
  });

  it("aborts active downloads when Save-Data is enabled and resumes when it is disabled", async () => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.install();
      const signals = stallDownloads(worker);
      const preparation = worker.probe({ saveData: false });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signals).toHaveLength(4);
      await worker.probe({ saveData: true });
      await preparation;
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      const resumed = worker.probe({ saveData: false });
      await vi.runAllTimersAsync();
      await resumed;
      for (const asset of offlineBootFixture.deferredAssets) {
        expect(worker.cache.has(worker.scope + asset.path)).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["complete", "abort", "timeout"])(
    "keeps offline downloads paused through a browser-owned probe and its quiet period: %s",
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const worker = createFetchServiceWorker("https://control.example/");
        worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
        const signals = stallDownloads(worker);
        const preparation = worker.probe({ saveData: false });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(signals).toHaveLength(4);
        const activity: boolean[] = [];
        const active = {
          postMessage(message: { active: boolean }) {
            activity.push(message.active);
            worker.foregroundActivity(message.active);
          },
        };
        vi.stubGlobal("navigator", {
          serviceWorker: { getRegistration: async () => ({ active }) },
        });
        vi.stubGlobal("window", { location: { href: worker.scope } });
        const pending = createDeferred<Response>();
        vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
          await worker.dispatch({
            ...options,
            url: url.href,
            destination: "",
            headers: new Headers(options.headers),
          });
          return pending.promise;
        });
        const probe = startGatewayProbe("wss://control.example/", 1_500);
        const overlapping = startGatewayProbe("wss://control.example/", 1_000);
        await vi.advanceTimersByTimeAsync(0);
        overlapping.abort();
        await vi.advanceTimersByTimeAsync(1_250);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(worker.fetch).toHaveBeenCalledTimes(4);
        expect(activity).toEqual([true]);
        if (outcome === "complete") {
          pending.resolve(Response.json({ ok: true, status: "live" }));
        } else if (outcome === "abort") {
          probe.abort();
        } else {
          await vi.advanceTimersByTimeAsync(250);
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(activity).toEqual([true, false]);
        pending.resolve(Response.json({ ok: true, status: "live" }));
        expect(await probe.result).toBe(outcome === "complete" ? "live" : "unavailable");
        expect(await overlapping.result).toBe("unavailable");
        worker.fetch.mockImplementation(async () => new Response("build asset"));
        await vi.advanceTimersByTimeAsync(999);
        expect(worker.fetch).toHaveBeenCalledTimes(4);
        await vi.runAllTimersAsync();
        await preparation;
        expect(worker.cache.has(worker.scope + offlineBootFixture.deferredAssets[0]!.path)).toBe(
          true,
        );
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["ordinary request", "older tab probe"])(
    "aborts background downloads for a foreground %s and resumes after it settles",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const worker = createFetchServiceWorker(
          kind === "older tab probe" ? "https://control.example/" : undefined,
        );
        worker.fetch.mockImplementation(async () => new Response("build asset"));
        await worker.install();
        const signals = stallDownloads(worker);
        const preparation = worker.probe({ saveData: false });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(signals).toHaveLength(4);
        const foreground = createDeferred<Response>();
        worker.fetch.mockImplementationOnce(() => foreground.promise);
        const request = worker.dispatch(
          kind === "older tab probe" ? legacyGatewayProbe(worker.scope) : undefined,
        );
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(signals).toHaveLength(4);
        foreground.resolve(new Response("foreground"));
        expect(await (await request)?.text()).toBe("foreground");
        worker.fetch.mockImplementation(async () => new Response("build asset"));
        await vi.advanceTimersByTimeAsync(999);
        expect(worker.cache.has(worker.scope + offlineBootFixture.deferredAssets[0]!.path)).toBe(
          false,
        );
        await vi.runAllTimersAsync();
        await preparation;
        for (const asset of offlineBootFixture.deferredAssets) {
          expect(worker.cache.has(worker.scope + asset.path)).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retires obsolete caches and announces updates when chunk promotion exceeds quota", async () => {
    const worker = createFetchServiceWorker();
    const asset = offlineBootFixture.deferredAssets[0]!;
    worker.priorCache.set(worker.scope + "__offline_shell__", new Response("previous shell"));
    worker.olderCache.set(worker.scope + asset.path, new Response("build asset"));
    worker.cachePut.mockRejectedValue(new DOMException("Cache full", "QuotaExceededError"));

    await worker.activate();

    expect(worker.cacheDelete.mock.calls).toEqual([["openclaw-control-older"]]);
    expect(worker.priorCache.has(worker.scope + "__offline_shell__")).toBe(true);
    expect(worker.cache.has(worker.scope + asset.path)).toBe(false);
    for (const client of worker.windowClients) {
      expect(client.postMessage).toHaveBeenCalledExactlyOnceWith(
        { type: "sw-updated", version: "dev" },
        [],
      );
    }
  });

  it("preserves verified unchanged chunks before retiring old versions, then skips them on resume", async () => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      const [reused, corrupt, ...remaining] = offlineBootFixture.deferredAssets;
      worker.olderCache.set(worker.scope + reused!.path, new Response("build asset"));
      worker.olderCache.set(worker.scope + corrupt!.path, new Response("corrupt"));
      worker.priorCache.set(worker.scope + "__offline_shell__", new Response("previous shell"));
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.install();
      await worker.activate();
      expect(worker.cacheDelete).toHaveBeenCalledWith("openclaw-control-older");
      expect(
        await worker.cache
          .get(worker.scope + reused!.path)
          ?.clone()
          .text(),
      ).toBe("build asset");
      expect(worker.cache.has(worker.scope + corrupt!.path)).toBe(false);
      for (const asset of remaining) {
        worker.cache.set(worker.scope + asset.path, new Response("build asset"));
      }
      worker.fetch.mockClear();
      worker.fetch.mockImplementation(async (_url, options) => {
        const response = await fetchWithIntegrity("data:text/javascript,corrupt", {
          integrity: options?.integrity,
        });
        return new Response(await response.arrayBuffer());
      });
      const rejected = worker.probe({ saveData: false });
      await vi.runAllTimersAsync();
      await rejected;
      expect(worker.cache.has(worker.scope + corrupt!.path)).toBe(false);
      expect(worker.fetch).toHaveBeenCalledExactlyOnceWith(
        worker.scope + corrupt!.path,
        expect.objectContaining({ integrity: corrupt!.integrity, priority: "low" }),
      );
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      const resumed = worker.probe({ saveData: false });
      await vi.runAllTimersAsync();
      await resumed;
      expect(worker.cache.has(worker.scope + corrupt!.path)).toBe(true);
      const downloads = worker.fetch.mock.calls.filter(([, options]) => !options?.method);
      expect(downloads).toHaveLength(2);
      expect(downloads[1]).toEqual([
        worker.scope + corrupt!.path,
        expect.objectContaining({ cache: "reload", integrity: corrupt!.integrity }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds stalled preparation, preserves completed assets, and resumes on a later probe", async () => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      worker.fetch
        .mockImplementationOnce(
          (_url, options) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Preparation timed out", "AbortError")),
                { once: true },
              );
            }),
        )
        .mockResolvedValueOnce(new Response("build asset"));
      let installed = false;
      const install = worker.install().then(() => {
        installed = true;
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(installed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(installed).toBe(true);
      await install;
      expect(worker.skipWaiting).toHaveBeenCalledOnce();
      expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(false);
      expect(worker.cache.has(worker.scope + offlineBootFixture.assets[1].path)).toBe(true);
      worker.fetch.mockResolvedValue(new Response("build asset"));
      await worker.probe();
      expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(true);
      expect(worker.fetch).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("finishes a partial install on coalesced online probes without redownloading completed assets", async () => {
    const worker = createFetchServiceWorker();
    const shellUrl = worker.scope + "__offline_shell__";
    worker.fetch
      .mockResolvedValueOnce(new Response("build asset"))
      .mockRejectedValueOnce(new TypeError("packet loss"));
    await worker.install();
    expect(worker.cache.has(shellUrl)).toBe(false);
    expect(worker.cache.has(worker.scope + offlineBootFixture.assets[0].path)).toBe(true);
    expect(worker.skipWaiting).toHaveBeenCalledOnce();

    worker.setOnline(false);
    await worker.probe();
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    expect(worker.cache.has(shellUrl)).toBe(false);

    const started = createDeferred();
    const resumed = createDeferred<Response>();
    worker.fetch.mockImplementationOnce(() => {
      started.resolve();
      return resumed.promise;
    });
    worker.setOnline(true);
    const firstProbe = worker.probe();
    const secondProbe = worker.probe();
    expect(worker.probeReply).toHaveBeenCalledTimes(3);
    expect(worker.probeReply).toHaveBeenLastCalledWith({ type: "sw-updated", version: "dev" });
    expect(worker.waitUntil).toHaveBeenCalledTimes(4);
    expect(worker.waitUntil.mock.calls[2]?.[0]).toBe(worker.waitUntil.mock.calls[3]?.[0]);
    await started.promise;
    expect(worker.fetch.mock.calls.slice(2)).toEqual([
      [
        worker.scope + offlineBootFixture.assets[1].path,
        {
          cache: "reload",
          credentials: "same-origin",
          redirect: "error",
          priority: "low",
          integrity: offlineBootFixture.assets[1].integrity,
          signal: expect.any(AbortSignal),
        },
      ],
    ]);
    expect(worker.cache.has(shellUrl)).toBe(false);
    resumed.resolve(new Response("build asset"));
    await Promise.all([firstProbe, secondProbe]);
    expect(worker.cache.has(shellUrl)).toBe(true);

    const writes = worker.cachePut.mock.calls.length;
    await worker.probe();
    expect(worker.fetch).toHaveBeenCalledTimes(3);
    expect(worker.cachePut).toHaveBeenCalledTimes(writes);
    worker.setOnline(false);
    worker.fetch.mockRejectedValue(new TypeError("Offline"));
    expect(
      await (await worker.dispatch({ url: worker.scope + "chat", mode: "navigate" }))?.text(),
    ).toContain("generic shell");
  });

  it("does not begin installation preparation while explicitly offline, then prepares on an online probe", async () => {
    const worker = createFetchServiceWorker(undefined, { online: false });
    await worker.install();
    await worker.probe();
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.cacheMatch).not.toHaveBeenCalled();
    expect(worker.cachePut).not.toHaveBeenCalled();
    expect(worker.skipWaiting).toHaveBeenCalledOnce();
    worker.setOnline(true);
    worker.fetch.mockImplementation(async () => new Response("build asset"));
    await worker.probe();
    expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(true);
  });

  it.each(["wrong bytes", "private response"])(
    "replaces %s in the current cache with integrity-matched bytes from an old build",
    async (invalid) => {
      const worker = createFetchServiceWorker();
      const url = worker.scope + offlineBootFixture.assets[0].path;
      worker.cache.set(
        url,
        new Response(invalid === "wrong bytes" ? "corrupt" : "build asset", {
          headers: invalid === "private response" ? { "Cache-Control": "private" } : {},
        }),
      );
      worker.priorCache.set(url, new Response("build asset"));
      worker.priorCache.set(worker.scope + "__offline_shell__", new Response("old shell"));
      worker.fetch.mockImplementation(async () => new Response("build asset"));
      await worker.probe();
      expect(worker.fetch).toHaveBeenCalledTimes(offlineBootFixture.assets.length - 1);
      for (const asset of offlineBootFixture.assets.slice(1)) {
        expect(worker.fetch).toHaveBeenCalledWith(worker.scope + asset.path, {
          credentials: "same-origin",
          redirect: "error",
          priority: "low",
          integrity: asset.integrity,
          signal: expect.any(AbortSignal),
        });
      }
      expect(await worker.cache.get(worker.scope + "__offline_shell__")?.text()).toContain(
        "generic shell",
      );
    },
  );

  it.each([
    "https://control.example/",
    "https://control.example/openclaw/",
    "https://control.example/openclaw",
  ])("warms build assets before control and serves generic routes beneath %s", async (scope) => {
    const worker = createFetchServiceWorker(scope);
    worker.fetch.mockImplementation(async (_url, options) =>
      options?.credentials === "same-origin"
        ? new Response("build asset", { headers: { "Content-Type": "application/javascript" } })
        : new Response("Sign in", {
            status: 401,
            headers: { "WWW-Authenticate": "Basic realm=Control" },
          }),
    );
    await worker.install();
    worker.setOnline(false);
    const base = scope.endsWith("/") ? scope : scope + "/";
    expect(worker.fetch.mock.calls).toEqual(
      offlineBootFixture.assets.map((asset) => [
        base + asset.path,
        {
          credentials: "same-origin",
          redirect: "error",
          priority: "low",
          integrity: asset.integrity,
          signal: expect.any(AbortSignal),
        },
      ]),
    );
    expect(worker.waitUntil).toHaveBeenCalledOnce();
    expect(worker.cachePut).toHaveBeenCalledBefore(worker.skipWaiting);
    worker.fetch.mockRejectedValue(new TypeError("Offline"));
    const routes = [
      "",
      "index.html",
      "chat",
      "chat/main/session?token=synthetic",
      "new",
      "new/",
      "settings/connection",
      "dashboard/main/session",
      "settings/agents/main/tools",
    ];
    for (const route of routes) {
      const response = await worker.dispatch({ url: base + route, mode: "navigate" });
      expect(response?.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      const html = await response?.text();
      expect(html).toContain(`src="${new URL(base).pathname}assets/app-AbCd1234.js"`);
      expect(html).toContain("generic shell");
      // The offline CSP omits 'wasm-unsafe-eval', so the document must declare
      // Terminal disabled for config refresh to reload before enabling it.
      expect(html).toMatch(/<html [^>]*\bdata-openclaw-terminal-enabled="false"[ >]/u);
      const map = /<script type="importmap">(.*?)<\/script>/u.exec(html ?? "")?.[1] ?? "";
      const assets = new URL(base).pathname + "assets/";
      expect(JSON.parse(map)).toEqual({
        imports: { [assets + "_app.js"]: assets + "app-AbCd1234.js" },
      });
      const hash = createHash("sha256").update(map).digest("base64");
      expect(response?.headers.get("Content-Security-Policy")).toBe(
        offlineBootFixture.csp.replace(/'sha256-[^']+'/u, `'sha256-${hash}'`),
      );
    }
    expect(worker.fetch).toHaveBeenCalledTimes(offlineBootFixture.assets.length + routes.length);
    expect([...worker.cache.keys()]).toEqual([
      ...offlineBootFixture.assets.map((asset) => base + asset.path),
      base + "__offline_shell__",
    ]);
  });

  it("uses the previous complete shell and its chunks while the new build is incomplete", async () => {
    const worker = createFetchServiceWorker(undefined, { online: false });
    worker.priorCache.set(worker.scope + "__offline_shell__", new Response("old shell"));
    worker.priorCache.set(worker.scope + "assets/old-AbCd1234.js", new Response("old asset"));
    worker.fetch.mockRejectedValue(new TypeError("Offline"));
    expect(
      await (await worker.dispatch({ url: worker.scope + "chat", mode: "navigate" }))?.text(),
    ).toBe("old shell");
    expect(
      await (await worker.dispatch({ url: worker.scope + "assets/old-AbCd1234.js" }))?.text(),
    ).toBe("old asset");
    expect(worker.fetch).toHaveBeenCalledOnce();
  });

  it("falls back on a network failure while online, but preserves authentication responses", async () => {
    const worker = createFetchServiceWorker();
    worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
    worker.fetch.mockRejectedValueOnce(new TypeError("VPN unavailable"));
    expect(
      await (
        await worker.dispatch({ url: worker.scope + "settings/connection", mode: "navigate" })
      )?.text(),
    ).toBe("shell");
    worker.fetch.mockResolvedValueOnce(
      new Response("Sign in", { status: 401, headers: { "WWW-Authenticate": "Basic" } }),
    );
    const denied = await worker.dispatch({
      url: worker.scope + "settings?view=compact",
      mode: "navigate",
    });
    expect(denied?.status).toBe(302);
    const nativeUrl = denied?.headers.get("Location");
    expect(nativeUrl).toBe(worker.scope + "settings?view=compact&openclaw_http_auth=1");
    expect(await worker.dispatch({ url: nativeUrl!, mode: "navigate" })).toBeUndefined();
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    worker.fetch.mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));
    const forbidden = await worker.dispatch({ url: worker.scope + "settings", mode: "navigate" });
    expect(forbidden?.status).toBe(403);
    expect(await forbidden?.text()).toBe("Forbidden");
  });

  it.each([500, 502, 503, 504])(
    "uses the cached shell for an online %i navigation, or preserves the server error without a shell",
    async (status) => {
      const worker = createFetchServiceWorker();
      const request = { url: worker.scope + "settings/connection", mode: "navigate" as const };
      const unavailable = new Response("Gateway unavailable", {
        status,
        headers: { "Content-Type": "text/html", "Retry-After": "10" },
      });
      worker.fetch.mockResolvedValue(unavailable);
      expect(await worker.dispatch(request)).toBe(unavailable);

      worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
      const recovered = await worker.dispatch(request);
      expect(recovered?.status).toBe(200);
      expect(await recovered?.text()).toBe("shell");
      worker.cacheMatch.mockRejectedValueOnce(new Error("storage denied"));
      expect(await worker.dispatch(request)).toBe(unavailable);
      expect(worker.fetch).toHaveBeenCalledTimes(3);
      expect(worker.cachePut).not.toHaveBeenCalled();
    },
  );

  it("keeps a complete previous generation on failed preparation, then retires only older generations", async () => {
    const worker = createFetchServiceWorker();
    worker.priorCache.set(worker.scope + "__offline_shell__", new Response("previous shell"));
    worker.fetch.mockRejectedValue(new TypeError("offline"));
    await worker.install();
    await worker.activate();
    expect(worker.cacheDelete.mock.calls).toEqual([["openclaw-control-older"]]);
    expect(worker.priorCache.has(worker.scope + "__offline_shell__")).toBe(true);
    worker.fetch.mockResolvedValue(new Response("build asset"));
    await worker.probe();
    expect(worker.cacheDelete.mock.calls).toEqual([["openclaw-control-older"]]);
    expect(worker.priorCache.has(worker.scope + "__offline_shell__")).toBe(true);
  });

  it("preserves an installing replacement cache when the active worker is probed", async () => {
    const worker = createFetchServiceWorker();
    worker.fetch.mockResolvedValue(new Response("build asset"));
    await worker.install();
    await worker.activate();
    const replacementName = "openclaw-control-next-fixture";
    const replacementCache = new Map([
      [worker.scope + "assets/next.js", new Response("installing replacement")],
    ]);
    worker.generations.set(replacementName, replacementCache);

    await worker.probe();

    expect(worker.generations.get(replacementName)).toBe(replacementCache);
    expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(true);
  });

  it.each([
    ["complete", "", 1_500],
    ["complete", "", 8_000],
    ["partial", "", 10_000],
    ["password-protected", "", 10_000],
    ["signed-out", "", 10_000],
    ["complete", "?offset=100", 10_000],
  ])("opens a %s copy of a stalled chat%s after %i ms", async (copy, query, waitMs) => {
    vi.useFakeTimers();
    try {
      const worker = createFetchServiceWorker();
      worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
      worker.fetch.mockImplementation(async (_url, options) =>
        options?.credentials === "omit" && copy === "password-protected"
          ? new Response("", { status: 401, headers: { "WWW-Authenticate": "Basic" } })
          : new Response("build asset", {
              status: copy === "partial" ? 404 : 200,
              headers: { "X-OpenClaw-Saved-Page-Wait-Ms": String(query ? 1_500 : waitMs) },
            }),
      );
      for (const signedIn of copy === "signed-out" ? [true, false] : [true]) {
        worker.fetch.mockClear();
        const preparation = worker.probe({ saveData: false }, signedIn, `${worker.scope}chat/main`);
        await vi.advanceTimersByTimeAsync(1_000);
        await preparation;
        if (!signedIn) {
          expect(
            worker.fetch.mock.calls.filter(([, options]) => options?.credentials === "omit"),
          ).toHaveLength(0);
        }
      }
      worker.fetch.mockClear();
      worker.fetch.mockImplementation(
        (_request, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("timeout", "AbortError")),
              { once: true },
            );
          }),
      );
      const pending = worker.dispatch({
        url: `${worker.scope}chat/main${query}`,
        mode: "navigate",
      });
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(worker.fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await (await pending)?.text()).toBe("shell");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves delayed destination sign-in challenges and published chats after forgetting this browser", async () => {
    vi.useFakeTimers();
    const delayed =
      (response: Response, delayMs: number) => (_request: unknown, options?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(response), delayMs);
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("timeout", "AbortError"));
            },
            { once: true },
          );
        });
    const okAsset = async () =>
      new Response("build asset", {
        status: 200,
        headers: { "X-OpenClaw-Saved-Page-Wait-Ms": "1500" },
      });
    try {
      const worker = createFetchServiceWorker();
      worker.cache.set(worker.scope + "__offline_shell__", new Response("shell"));
      worker.fetch.mockImplementation(okAsset);
      const rootPrep = worker.probe({ saveData: false }, true, worker.scope);
      await vi.advanceTimersByTimeAsync(1_000);
      await rootPrep;

      worker.fetch.mockImplementation(
        delayed(
          new Response("Sign in", { status: 401, headers: { "WWW-Authenticate": "Basic" } }),
          5_000,
        ),
      );
      const protectedNav = worker.dispatch({ url: `${worker.scope}chat/main`, mode: "navigate" });
      await vi.advanceTimersByTimeAsync(5_000);
      const redirected = await protectedNav;
      expect(redirected?.status).toBe(302);
      expect(redirected?.headers.get("Location")).toBe(
        `${worker.scope}chat/main?openclaw_http_auth=1`,
      );
      expect(worker.cache.has(`${worker.scope}__early_open__`)).toBe(false);

      worker.fetch.mockImplementation(okAsset);
      const sessionEntry = `${worker.scope}__openclaw__/session-entry`;
      const chatPath = encodeURIComponent(`${new URL(worker.scope).pathname}chat/main`);
      const chatPrep = worker.probe({ saveData: false }, true, `${sessionEntry}?path=${chatPath}`);
      await vi.advanceTimersByTimeAsync(1_000);
      await chatPrep;
      expect(worker.cache.has(`${worker.scope}__early_open__`)).toBe(true);

      await worker.retireEarlyOpen();
      worker.fetch.mockImplementation(delayed(new Response("published chat"), 5_000));
      const publishedNav = worker.dispatch({ url: `${worker.scope}chat/main`, mode: "navigate" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await (await publishedNav)?.text()).toBe("published chat");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<ResponseInit>([
    { status: 401 },
    { status: 200, headers: { "Content-Type": "text/html" } },
    { status: 200, headers: { "Cache-Control": "private, max-age=100" } },
    { status: 200, headers: { "Cache-Control": "public, no-store" } },
    { status: 200, headers: { Vary: "Origin, Cookie" } },
    { status: 200, headers: { "WWW-Authenticate": 'Basic realm="synthetic"' } },
  ])("does not publish an incomplete or login-contaminated shell: %j", async (init) => {
    const worker = createFetchServiceWorker();
    worker.fetch
      .mockResolvedValueOnce(new Response("rejected asset", init))
      .mockResolvedValueOnce(new Response("valid asset"));
    await worker.install();
    expect(worker.cache.has(worker.scope + "__offline_shell__")).toBe(false);
    expect(worker.cache.has(worker.scope + offlineBootFixture.assets[0].path)).toBe(false);
    expect(worker.cache.has(worker.scope + offlineBootFixture.assets[1].path)).toBe(true);
    expect(worker.skipWaiting).toHaveBeenCalledOnce();
  });

  it("uses the same public URL key for install fetches and module requests with Origin", async () => {
    const worker = createFetchServiceWorker();
    worker.fetch.mockImplementation(
      async () => new Response("asset", { headers: { Vary: "Origin" } }),
    );
    await worker.install();
    const url = worker.scope + "assets/app-AbCd1234.js";
    const response = await worker.dispatch({
      url,
      headers: new Headers({ Origin: "https://control.example" }),
    });
    expect(await response?.text()).toBe("asset");
    expect(worker.cacheMatch).toHaveBeenCalledWith(url, {
      cacheName: "openclaw-control-dev-fixture",
    });
    expect(worker.fetch).toHaveBeenCalledTimes(offlineBootFixture.assets.length);
  });

  it.each(["cacheMatch", "cachePut"] as const)(
    "preserves delivery and the fetch lifetime when %s fails",
    async (operation) => {
      const worker = createFetchServiceWorker();
      worker.fetch.mockResolvedValueOnce(new Response("asset"));
      worker[operation].mockRejectedValueOnce(new Error("storage denied"));
      expect(
        await (await worker.dispatch({ url: worker.scope + "assets/app-AbCd1234.js" }))?.text(),
      ).toBe("asset");
      expect(worker.fetch).toHaveBeenCalledOnce();
      expect(worker.waitUntil).toHaveBeenCalledOnce();
    },
  );
});
