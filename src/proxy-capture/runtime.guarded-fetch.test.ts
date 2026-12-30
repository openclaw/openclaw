import type { ServerResponse } from "node:http";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import type { Model, StreamFn } from "../llm/types.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resolveImageRequestEndpoint } from "../media-understanding/resolve.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
} from "../state/openclaw-state-db-cache.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { resolveDebugProxySettings } from "./env.js";
import { finalizeDebugProxyCaptureAsync, initializeDebugProxyCaptureAsync } from "./runtime.js";
import { createDebugProxyCaptureReaderAsync } from "./store-readonly.async.js";
import { acquireDebugProxyCaptureStoreAsync } from "./store.async.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    cleanup();
  }),
);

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
  it.each(["HTTP", "NDJSON"] as const)(
    "masks selected prefixed vision credentials in persisted %s capture",
    async (format) => {
      const fixture = await captureRoots();
      const credential = "violet-capture/+bare-value";
      const expectedBody =
        JSON.stringify({
          error: "vision rejected bare=*** rendered=***; trace=fixture-id safe end",
          status: 400,
        }) + (format === "NDJSON" ? "\n" : "");
      const image = Buffer.from("synthetic-image").toString("base64");
      let receivedHeader: string | string[] | undefined;
      let receivedBody = "";
      try {
        await withServer(
          (request, response) => {
            receivedHeader = request.headers["x-api-key"];
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              receivedBody = Buffer.concat(chunks).toString();
              const rendered = typeof receivedHeader === "string" ? receivedHeader : "missing";
              const bare = rendered.startsWith("Vision::") ? rendered.slice(8) : "missing";
              const body = JSON.stringify({
                error: `vision rejected bare=${bare} rendered=${rendered}; trace=fixture-id safe end`,
                status: 400,
              });
              response.writeHead(format === "HTTP" ? 400 : 200, {
                "content-type": format === "HTTP" ? "application/json" : "application/x-ndjson",
              });
              response.end(body + (format === "NDJSON" ? "\n" : ""));
            });
          },
          async (baseUrl) => {
            const { createOllamaStreamFn } = await loadBundledPluginFacade<{
              createOllamaStreamFn: (baseUrl: string) => StreamFn;
            }>({ pluginId: "ollama", artifactBasename: "runtime-api.js" });
            const model: Model = {
              id: "vision-fixture",
              name: "Vision fixture",
              provider: "ollama",
              api: "ollama",
              baseUrl,
              reasoning: false,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 256,
            };
            const options = {
              apiKey: "fixture-chat-key",
              requestEndpoint: await resolveImageRequestEndpoint(undefined, {
                provider: "ollama",
                baseUrl,
                request: {
                  auth: {
                    mode: "header",
                    headerName: "X-API-Key",
                    prefix: "Vision::",
                    value: ` ${credential} `,
                  },
                },
              }),
            };
            const output = await (
              await createOllamaStreamFn(baseUrl)(
                model,
                {
                  messages: [
                    {
                      role: "user",
                      content: [
                        { type: "text", text: "Describe the fixture." },
                        { type: "image", data: image, mimeType: "image/png" },
                      ],
                      timestamp: 0,
                    },
                  ],
                },
                options,
              )
            ).result();
            expect(output.stopReason).toBe("error");
            expect(output.errorMessage).toContain("400");
            expect(output.errorMessage).toContain("trace=fixture-id safe end");
            expect(JSON.stringify(output)).not.toContain(credential);
          },
        );
        expect(receivedHeader).toBe("Vision::violet-capture/+bare-value");
        expect(JSON.parse(receivedBody).messages).toMatchObject([{ images: [image] }]);
        await fixture.close();
        const events = (await fixture.readEvents())
          .flat()
          .filter((event) => event.path === "/api/chat");
        expect(events.filter((event) => event.kind === "request")).toHaveLength(1);
        const terminals = events.filter(
          (event) => event.kind === "response" || event.kind === "error",
        );
        expect(terminals).toHaveLength(1);
        const terminal = expectDefined(terminals[0], "vision capture terminal");
        expect(terminal.status).toBe(format === "HTTP" ? 400 : 200);
        expect(terminal.dataText).toBe(expectedBody);
        if (terminal.kind === "error") {
          expect(terminal.direction).toBe("local");
          expect(JSON.parse(String(terminal.metaJson))).toMatchObject({
            bodyCapture: "failed",
            stage: "response-body",
          });
        } else {
          expect(terminal.direction).toBe("inbound");
        }
        const reader = createDebugProxyCaptureReaderAsync({
          env: { ...process.env, OPENCLAW_STATE_DIR: fixture.roots[1] },
        });
        expect(await reader.readBlob(String(terminal.dataBlobId))).toBe(expectedBody);
        expect(JSON.stringify(events)).not.toContain(credential);
      } finally {
        await fixture.close();
      }
    },
  );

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
