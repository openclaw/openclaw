import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
} from "../state/openclaw-state-db-cache.js";
import { resolveDebugProxySettings } from "./env.js";
import { finalizeDebugProxyCaptureAsync, initializeDebugProxyCaptureAsync } from "./runtime.js";
import { createDebugProxyCaptureReaderAsync } from "./store-readonly.async.js";
import { acquireDebugProxyCaptureStoreAsync } from "./store.async.js";

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function captureRoots() {
  const roots = [tempDirs.make("capture-guard-a-"), tempDirs.make("capture-guard-b-")];
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", originalFetch);
  vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "1");
  vi.stubEnv("OPENCLAW_DEBUG_PROXY_SESSION_ID", undefined);
  vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", roots[0]);
  const first = resolveDebugProxySettings();
  await initializeDebugProxyCaptureAsync("first", first);
  const firstLease = await acquireDebugProxyCaptureStoreAsync();
  const savedWrapper = globalThis.fetch;
  vi.stubEnv("OPENCLAW_STATE_DIR", roots[1]);
  const second = resolveDebugProxySettings();
  const secondLease = await acquireDebugProxyCaptureStoreAsync();
  expect(second.sessionId).toBe(first.sessionId);
  const settings = [first, second];
  const leases = [firstLease, secondLease];
  let closing: Promise<void> | undefined;
  return {
    roots,
    settings,
    leases,
    savedWrapper,
    readEvents: () =>
      Promise.all(
        roots.map((root, index) =>
          createDebugProxyCaptureReaderAsync({
            env: { ...process.env, OPENCLAW_STATE_DIR: root },
          })
            .getSessionEvents(settings[index]!.sessionId)
            .then((events) => events.toReversed()),
        ),
      ),
    close() {
      closing ??= (async () => {
        for (const [index, lease] of leases.entries()) {
          await finalizeDebugProxyCaptureAsync(settings[index]);
          await lease.release();
          await closeOpenClawStateDatabaseByPathAsync(lease.store.dbPath);
        }
      })();
      return closing;
    },
  };
}

describe("guarded capture ownership", () => {
  it("normalizes symbol-bearing RequestInit overrides as sent by the global fetch transport", async () => {
    const fixture = await captureRoots();
    try {
      await withServer(
        (request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            response.setHeader("content-type", "application/json");
            response.end(
              JSON.stringify({
                method: request.method,
                originalHeader: request.headers["x-original"],
                overrideHeader: request.headers["x-override"],
                hiddenHeader: request.headers["x-hidden"],
                body: Buffer.concat(chunks).toString(),
              }),
            );
          });
        },
        async (baseUrl) => {
          const request = new Request(`${baseUrl}/overrides`, {
            method: "PUT",
            headers: { "x-original": "original" },
            body: "original body",
          });
          const headers = { "x-override": "override", "content-type": "application/json" };
          Object.defineProperties(headers, {
            "x-hidden": { value: "yes", enumerable: false },
            [Symbol("sensitiveHeaders")]: { value: new Set(["content-type"]), enumerable: false },
          });
          const response = await fixture.savedWrapper(request, {
            method: "POST",
            headers,
            body: "override body",
          });
          expect(await response.json()).toEqual({
            method: "POST",
            overrideHeader: "override",
            hiddenHeader: "yes",
            body: "override body",
          });
          expect(Object.getOwnPropertySymbols(headers)).toHaveLength(1);
        },
      );
      await fixture.close();
      const [events] = await fixture.readEvents();
      expect(events?.[0]).toMatchObject({
        kind: "request",
        method: "POST",
        dataText: "override body",
      });
      expect(JSON.parse(String(events?.[0]?.headersJson))).toEqual({
        "content-type": "application/json",
        "x-override": "override",
        "x-hidden": "yes",
      });
    } finally {
      await fixture.close();
    }
  });

  it("redacts declared values on every hop of a cross-origin redirect", async () => {
    const fixture = await captureRoots();
    const value = "agent:main:\u4f1a\u8b70";
    const sent: (string | undefined)[] = [];
    try {
      await withServer(
        (request, response) => {
          sent.push(request.headers["x-trace"]?.toString());
          request.resume();
          if (request.url === "/mcp") {
            const location = new URL(`/next?who=${value}`, `http://${request.headers.host}`);
            location.hostname = "localhost";
            response.writeHead(307, { location: location.href }).end();
          } else {
            response.end(`quota exceeded for ${value}`);
          }
        },
        async (baseUrl) => {
          const result = await fetchWithSsrFGuard({
            url: `${baseUrl}/mcp`,
            policy: { allowPrivateNetwork: true },
            init: { headers: { "x-trace": `session=${encodeURI(value)}` } },
            originBoundHeaderNames: ["x-trace"],
            capture: { sensitiveRequestHeaderNames: ["x-trace"], sensitiveValues: [value] },
          });
          try {
            expect(await result.response.text()).toBe(`quota exceeded for ${value}`);
          } finally {
            await result.release();
          }
        },
      );
      expect(sent).toEqual([`session=${encodeURI(value)}`, undefined]);
      await fixture.close();
      const events = (await fixture.readEvents()).flat();
      expect(events.filter((event) => event.kind === "request")).toHaveLength(2);
      const text = decodeURIComponent(JSON.stringify(events));
      expect(text).toContain("quota exceeded for ***");
      expect(text).not.toContain(value);
    } finally {
      await fixture.close();
    }
  });

  it("captures redacted Blob bytes before a custom fetch can mutate its input", async () => {
    const nativeFetch = globalThis.fetch;
    const fixture = await captureRoots();
    const secret = "synthetic-blob-capture-secret";
    registerSecretValueForRedaction(secret);
    const wire = JSON.stringify({ message: "retained 🦞 history", credential: secret });
    try {
      await withServer(
        (request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => response.end(Buffer.concat(chunks)));
        },
        async (baseUrl) => {
          const result = await fetchWithSsrFGuard({
            url: `${baseUrl}/blob`,
            pinDns: false,
            policy: { allowPrivateNetwork: true },
            init: {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: new Blob([wire]),
            },
            fetchImpl: async (input, init) => {
              const response = await nativeFetch(input, init);
              if (init?.body instanceof Uint8Array) {
                init.body.fill(0);
              }
              return response;
            },
          });
          try {
            expect(await result.response.text()).toBe(wire);
          } finally {
            await result.release();
          }
        },
      );
      await fixture.close();
      const requests = (await fixture.readEvents())
        .flat()
        .filter((event) => event.kind === "request");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "POST",
        path: "/blob",
        contentType: "application/json",
        dataText: '{"message":"retained 🦞 history","credential":"[REDACTED]"}',
      });
    } finally {
      await fixture.close();
    }
  });

  it("persists redacted JSON from a bounded Responses request byte view", async () => {
    const secret = "synthetic-responses-capture-secret";
    const wire = JSON.stringify({ input: "synthetic 🦞", credential: secret, route: "mint" });
    const expected = '{"input":"synthetic 🦞","credential":"[REDACTED]","route":"***"}';
    const bytes = new TextEncoder().encode(`!${wire}!`);
    const fixture = await captureRoots();
    registerSecretValueForRedaction(secret);
    try {
      await withServer(
        (request, response) => {
          response.statusCode = request.headers.authorization === "Bearer mint" ? 200 : 401;
          request.pipe(response);
        },
        async (baseUrl) => {
          const result = await fetchWithSsrFGuard({
            url: `${baseUrl}/responses`,
            pinDns: false,
            policy: { allowPrivateNetwork: true },
            init: {
              method: "POST",
              headers: [
                ["content-type", "application/json"],
                ["Authorization", "Bearer mint"],
              ],
              body: bytes.subarray(1, -1),
            },
          });
          try {
            expect(result.response.status).toBe(200);
            expect(await result.response.text()).toBe(wire);
          } finally {
            await result.release();
          }
        },
      );
      await fixture.close();
      const requests = (await fixture.readEvents())
        .flat()
        .filter((event) => event.kind === "request");
      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(JSON.parse(String(request?.headersJson))).toMatchObject({
        authorization: "[REDACTED]",
      });
      expect(request).toMatchObject({
        method: "POST",
        path: "/responses",
        contentType: "application/json",
        dataText: expected,
        dataBlobId: expect.any(String),
      });
      const reader = createDebugProxyCaptureReaderAsync({
        env: { ...process.env, OPENCLAW_STATE_DIR: fixture.roots[1] },
      });
      expect(await reader.readBlob(String(request?.dataBlobId))).toBe(expected);
    } finally {
      await fixture.close();
    }
  });

  it("records an active transport rejection once through the global owner", async () => {
    const fixture = await captureRoots();
    const arrived = createDeferredCore<ServerResponse>();
    const controller = new AbortController();
    const secret = "fixture-transport-secret";
    registerSecretValueForRedaction(secret);
    const reason = new Error(`caller abort ${secret}: local-mint`);
    try {
      await withServer(
        (request, response) => {
          request.resume();
          arrived.resolve(response);
        },
        async (baseUrl) => {
          const operation = fetchWithSsrFGuard({
            url: `${baseUrl}/rejection/mint`,
            init: { headers: { Cookie: "route=mint; region=west" } },
            pinDns: false,
            policy: { allowPrivateNetwork: true },
            signal: controller.signal,
            capture: false,
          }).then(
            (value) => ({ value, error: undefined }),
            (error: unknown) => ({ value: undefined, error }),
          );
          const response = await arrived.promise;
          controller.abort(reason);
          response.end();
          const completed = await operation;
          expect(completed.error).toBe(reason);
          expect(completed.value).toBeUndefined();
        },
      );
      await fixture.close();
      const events = await fixture.readEvents();
      expect(events.map((rows) => rows.length)).toEqual([1, 0]);
      const event = events[0]![0]!;
      expect(event).toMatchObject({
        kind: "error",
        direction: "local",
        method: "GET",
        path: "/rejection/***",
        errorText: "caller abort [REDACTED]: local-***",
      });
      expect(event.status).toBeNull();
      expect(JSON.parse(String(event.metaJson))).toMatchObject({
        captureOrigin: "global-fetch",
      });
    } finally {
      controller.abort();
      await fixture.close();
    }
  });

  it.each(["response", "abort"] as const)(
    "keeps a delayed caller %s while retired admissions stay fenced",
    async (outcome) => {
      const fixture = await captureRoots();
      const arrived = createDeferredCore<ServerResponse>();
      const controller = new AbortController();
      const reason = new Error("fixture caller abort");
      let replacement: Awaited<ReturnType<typeof acquireDebugProxyCaptureStoreAsync>> | undefined;
      try {
        await withServer(
          (request, response) => {
            request.resume();
            arrived.resolve(response);
          },
          async (baseUrl) => {
            const operation = fetchWithSsrFGuard({
              url: `${baseUrl}/delayed`,
              pinDns: false,
              policy: { allowPrivateNetwork: true },
              signal: controller.signal,
            }).then(
              (value) => ({ value, error: undefined }),
              (error: unknown) => ({ value: undefined, error }),
            );
            const response = await arrived.promise;
            await fixture.close();
            await initializeDebugProxyCaptureAsync("replacement", fixture.settings[1]);
            replacement = await acquireDebugProxyCaptureStoreAsync();
            if (outcome === "abort") {
              controller.abort(reason);
            }
            response.writeHead(200, { "x-fixture": "late-response" });
            response.end("late response");
            const completed = await operation;
            if (outcome === "abort") {
              expect(completed.error).toBe(reason);
              expect(completed.value).toBeUndefined();
            } else {
              expect(completed.error).toBeUndefined();
              expect(completed.value!.response.headers.get("x-fixture")).toBe("late-response");
              expect(await completed.value!.response.text()).toBe("late response");
              await completed.value!.release();
            }
            await finalizeDebugProxyCaptureAsync(fixture.settings[1]);
            expect(
              await replacement.store.getSessionEvents(fixture.settings[1]!.sessionId),
            ).toEqual([]);
            expect((await fixture.readEvents()).map((events) => events.length)).toEqual([0, 0]);
          },
        );
      } finally {
        controller.abort();
        await finalizeDebugProxyCaptureAsync(fixture.settings[1]);
        await replacement?.release();
        await fixture.close();
      }
    },
  );
});
