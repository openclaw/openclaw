import type { ServerResponse } from "node:http";
import type { Dispatcher } from "undici";
import { describe, expect, it, vi } from "vitest";
import { createBoundedProviderBinaryStream } from "../../plugin-sdk/provider-binary-stream.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { captureHttpExchange } from "../../proxy-capture/runtime.js";
import type { CaptureEventRecord } from "../../proxy-capture/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { expectCollected } from "../../test-utils/retention.js";
import { readResponseTextPrefix, readResponseWithLimit } from "../http-body.js";
import { fetchWithSsrFGuard } from "./fetch-guard.js";
import { wrapGuardedBodyStream } from "./guarded-body-stream.js";
import { PinnedDispatcherPool } from "./pinned-dispatcher-pool.js";
import { fetchWithRuntimeDispatcher, type DispatcherAwareRequestInit } from "./runtime-fetch.js";

async function withinDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("guard release did not settle")), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("guarded request release", () => {
  it("drops uploaded request bodies while the response is still open", async () => {
    let uploads = 0;
    let cancellations = 0;
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBeInstanceOf(Uint8Array);
      uploads++;
      return new Response(
        new ReadableStream({
          cancel() {
            cancellations++;
          },
        }),
      );
    };
    async function upload() {
      const body = new Uint8Array(1024);
      const reference = new WeakRef(body);
      const { response, release } = await fetchWithSsrFGuard({
        url: "http://127.0.0.1/upload",
        policy: { allowPrivateNetwork: true },
        init: { method: "POST", body },
        capture: false,
        fetchImpl,
      });
      if (!response.body) {
        throw new Error("Expected a streaming response");
      }
      return {
        reference,
        release,
        stream: wrapGuardedBodyStream({ body: response.body, cleanup: release }),
      };
    }
    const requests = await Promise.all([upload(), upload()]);
    try {
      expect(uploads).toBe(2);
      expect(cancellations).toBe(0);
      await expectCollected(...requests.map(({ reference }) => reference));
    } finally {
      await Promise.all(
        requests.map(async ({ stream, release }) => {
          await stream.cancel();
          await release();
        }),
      );
    }
    expect(cancellations).toBe(2);
  });

  it.each([
    { name: "Blob content type", init: {} },
    { name: "explicit content type", init: { headers: { "content-type": "application/json" } } },
    { name: "keepalive", init: { keepalive: true } },
    { name: "no-cors", init: { mode: "no-cors" as const } },
  ])("replays immutable request bytes across guarded redirects with $name", async ({ init }) => {
    const payload = '{"message":"retained 🦞 request"}';
    const body = new Blob([payload], { type: "text/plain" });
    const requests: Array<{
      path: string | undefined;
      body: string;
      type?: string;
      length?: string;
    }> = [];
    let admissions = 0;
    await withServer(
      (request, response) => {
        let received = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          received += chunk;
        });
        request.on("end", () => {
          requests.push({
            path: request.url,
            body: received,
            type: request.headers["content-type"],
            length: request.headers["content-length"],
          });
          if (request.url === "/start") {
            response.writeHead(307, { location: "/complete" }).end();
          } else {
            response.end("complete");
          }
        });
      },
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: `${baseUrl}/start`,
          init: { method: "POST", body, ...init },
          policy: { allowPrivateNetwork: true },
          beforeRequest: () => {
            admissions++;
          },
        });
        try {
          expect((await readResponseWithLimit(result.response, 32)).toString("utf8")).toBe(
            "complete",
          );
          expect(requests).toEqual(
            ["/start", "/complete"].map((path) => ({
              path,
              body: payload,
              type: new Headers(init.headers).get("content-type") ?? body.type,
              length: String(Buffer.byteLength(payload)),
            })),
          );
          expect(admissions).toBe(2);
          expect(
            (await readResponseWithLimit(new Response(body), body.size)).toString("utf8"),
          ).toBe(payload);
        } finally {
          await result.release();
        }
      },
    );
  });

  it.each(["unread", "prefix", "overflow", "wrapped", "binary"] as const)(
    "ends only the %s request while a captured sibling keeps its pooled transport",
    async (readerKind) => {
      const abandonedClosed = createDeferredCore();
      const heldResponse = createDeferredCore<ServerResponse>();
      const parent = new AbortController();
      const pool = new PinnedDispatcherPool();
      const dispatchers: Array<Dispatcher | undefined> = [];
      const captures = new Map<string, ReturnType<typeof createDeferredCore<CaptureEventRecord>>>();
      const releases: Array<() => Promise<void>> = [];
      const fetchImpl = async (input: RequestInfo | URL, init?: DispatcherAwareRequestInit) => {
        dispatchers.push(init?.dispatcher);
        const url = input instanceof Request ? input.url : input.toString();
        const captured = createDeferredCore<CaptureEventRecord>();
        captures.set(new URL(url).pathname, captured);
        const response = await fetchWithRuntimeDispatcher(input, init);
        captureHttpExchange(
          { url, method: "GET", response, signal: init?.signal ?? undefined },
          {
            enabled: true,
            required: false,
            dbPath: "unused-memory-sink",
            blobDir: "unused-memory-sink",
            certDir: "unused-memory-sink",
            sessionId: "guard-release-test",
            sourceProcess: "test",
          },
          {
            getStore: () => ({
              upsertSession() {},
              endSession() {},
              recordEvent(event) {
                if (event.kind === "response" || event.kind === "error") {
                  captured.resolve(event);
                }
              },
            }),
            persistEventPayload: (_store, { data }) =>
              Buffer.isBuffer(data) ? { dataText: data.toString("utf8") } : {},
          },
        );
        return response;
      };

      await withServer(
        (request, response) => {
          if (request.url === "/abandoned") {
            request.socket.once("close", () => abandonedClosed.resolve());
            response.writeHead(503);
            response.write("unused error body");
          } else if (request.url === "/held") {
            response.write("kept");
            heldResponse.resolve(response);
          } else {
            response.end("complete");
          }
        },
        async (baseUrl) => {
          let heldBody: Promise<Buffer> | undefined;
          let abandonedOperation: Promise<void> | undefined;
          const get = async (path: string) => {
            const result = await fetchWithSsrFGuard({
              url: `${baseUrl}${path}`,
              fetchImpl,
              signal: parent.signal,
              timeoutMs: 5_000,
              policy: { allowPrivateNetwork: true, hostnameAllowlist: ["127.0.0.1"] },
              dispatcherPool: pool,
            });
            releases.push(result.release);
            return result;
          };
          try {
            const abandoned = await get("/abandoned");
            const held = await get("/held");
            heldBody = readResponseWithLimit(held.response, 32);
            void heldBody.catch(() => undefined);
            expect(abandoned.response.status).toBe(503);
            expect(held.dispatcherReused).toBe(true);
            expect(dispatchers[0]).toBeDefined();
            expect(dispatchers[1]).toBe(dispatchers[0]);

            abandonedOperation = (async () => {
              const reason = new Error("body limit reached");
              if (readerKind === "wrapped") {
                const wrapped = wrapGuardedBodyStream({
                  body: abandoned.response.body!,
                  cleanup: abandoned.release,
                });
                const reader = wrapped.getReader();
                try {
                  expect((await reader.read()).value?.byteLength).toBeGreaterThan(0);
                  await reader.cancel(reason);
                } finally {
                  reader.releaseLock();
                }
                return;
              }
              try {
                if (readerKind === "prefix") {
                  expect(await readResponseTextPrefix(abandoned.response, 4)).toMatchObject({
                    text: "unus",
                    truncated: true,
                  });
                } else if (readerKind === "overflow") {
                  await expect(
                    readResponseWithLimit(abandoned.response, 4, {
                      onOverflow: () => reason,
                    }),
                  ).rejects.toBe(reason);
                } else if (readerKind === "binary") {
                  const bounded = createBoundedProviderBinaryStream(abandoned.response.body!, {
                    maxBytes: 4,
                    createOverflowError: () => reason,
                    createReleaseError: () => reason,
                    cleanup: abandoned.release,
                  });
                  const reader = bounded.stream.getReader();
                  try {
                    const chunks: Uint8Array[] = [];
                    await expect(
                      (async () => {
                        while (true) {
                          const chunk = await reader.read();
                          if (chunk.done) {
                            return;
                          }
                          chunks.push(chunk.value);
                        }
                      })(),
                    ).rejects.toBe(reason);
                    expect(Buffer.concat(chunks).toString()).toBe("unus");
                  } finally {
                    reader.releaseLock();
                    await bounded.release();
                  }
                }
              } finally {
                await abandoned.release();
              }
            })();
            await withinDeadline(abandonedOperation.then(() => abandonedClosed.promise));
            expect(parent.signal.aborted).toBe(false);
            expect(await withinDeadline(captures.get("/abandoned")!.promise)).toMatchObject({
              kind: "error",
            });

            (await heldResponse.promise).end("-alive");
            expect((await withinDeadline(heldBody)).toString("utf8")).toBe("kept-alive");
            await held.release();
            expect(await withinDeadline(captures.get("/held")!.promise)).toMatchObject({
              kind: "response",
              status: 200,
              dataText: "kept-alive",
            });

            const completed = await get("/complete");
            expect(completed.dispatcherReused).toBe(true);
            expect(dispatchers[2]).toBe(dispatchers[0]);
            const completedClone = completed.response.clone();
            expect(completedClone.url).toBe(completed.response.url);
            expect(completedClone.redirected).toBe(completed.response.redirected);
            expect(completedClone.type).toBe(completed.response.type);
            expect(() => completed.response.headers.set("x-openclaw-test", "1")).toThrow();
            expect(() => completedClone.headers.set("x-openclaw-test", "1")).toThrow();
            const [completedBody, completedCloneBody] = await Promise.all([
              readResponseWithLimit(completed.response, 32),
              readResponseWithLimit(completedClone, 32),
            ]);
            expect(completedBody.toString("utf8")).toBe("complete");
            expect(completedCloneBody.toString("utf8")).toBe("complete");
            await completed.release();
            expect(await withinDeadline(captures.get("/complete")!.promise)).toMatchObject({
              kind: "response",
              status: 200,
              dataText: "complete",
            });
            expect(parent.signal.aborted).toBe(false);
          } finally {
            parent.abort();
            await abandonedOperation?.catch(() => undefined);
            await heldBody?.catch(() => undefined);
            await Promise.all(releases.map((release) => release()));
            await pool.closeAll();
          }
        },
      );
    },
  );

  it.each(["resolvePolicy", "resolveDispatcherPolicy"] as const)(
    "clears the request deadline when %s throws",
    async (resolver) => {
      vi.useFakeTimers();
      try {
        const refuse = () => {
          throw new Error("destination refused");
        };
        await expect(
          fetchWithSsrFGuard({ url: "https://1.1.1.1/", timeoutMs: 60_000, [resolver]: refuse }),
        ).rejects.toThrow("destination refused");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves cancellation from init.signal without a timeout", async () => {
    const parent = new AbortController();
    const reason = new Error("caller stopped");
    await withServer(
      (_request, response) => response.write("unfinished"),
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: baseUrl,
          init: { signal: parent.signal },
          policy: { allowPrivateNetwork: true },
        });
        const body = readResponseWithLimit(result.response, 32);
        try {
          parent.abort(reason);
          await expect(withinDeadline(body)).rejects.toBe(reason);
          await result.release();
          expect(parent.signal.reason).toBe(reason);
        } finally {
          parent.abort();
          await result.release();
        }
      },
    );
  });

  it("gives the explicit caller signal precedence over init.signal with a timeout", async () => {
    const parent = new AbortController();
    const ignored = new AbortController();
    const reason = new Error("explicit caller stopped");
    await withServer(
      (_request, response) => response.write("unfinished"),
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: baseUrl,
          signal: parent.signal,
          init: { signal: ignored.signal },
          timeoutMs: 5_000,
          policy: { allowPrivateNetwork: true },
        });
        const body = readResponseWithLimit(result.response, 32);
        try {
          ignored.abort(new Error("ignored init signal"));
          parent.abort(reason);
          await expect(withinDeadline(body)).rejects.toBe(reason);
        } finally {
          parent.abort();
          await result.release();
        }
      },
    );
  });
});
