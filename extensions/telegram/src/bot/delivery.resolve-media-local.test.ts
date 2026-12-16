import type * as Dns from "node:dns/promises";
import { readFile, writeFile } from "node:fs/promises";
import { Bot, Context, GrammyError } from "grammy";
import type { Api } from "grammy";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createOpenClawTestState,
  withOpenClawTestState,
  type OpenClawTestState,
} from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramBotInfoForTest } from "../bot.create-telegram-bot.test-support.js";
import { useTelegramHttpFixture } from "../send.telegram-http.test-support.js";
import { resolveMedia } from "./delivery.resolve-media.js";
import type { TelegramContext } from "./types.js";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof Dns & { default: typeof Dns }>();
  const overrides = {
    lookup,
  };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

describe("Telegram media acquisition through grammY and the media store", () => {
  const fixture = useTelegramHttpFixture();
  let state: OpenClawTestState;
  let api: Api;
  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "telegram-media-acquisition" });
    api = new Bot(fixture.cfg.channels.telegram.botToken, {
      client: { apiRoot: fixture.cfg.channels.telegram.apiRoot },
    }).api;
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    fixture.responseFor = (method) =>
      method === "getFile" ? { file_id: "file", file_path: "photos/file.png" } : undefined;
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await state.cleanup();
  });
  const context = () => {
    const ctx = new Context(
      {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1736380800,
          chat: { id: 123, type: "private", first_name: "Ada" },
          from: { id: 123, is_bot: false, first_name: "Ada" },
          document: { file_id: "file", file_unique_id: "unique", file_name: "original.png" },
        },
      },
      api,
      telegramBotInfoForTest,
    );
    if (!ctx.has("message")) {
      throw new Error("Expected Telegram media message");
    }
    return ctx;
  };

  it("preserves actual bytes and the original filename after getFile recovery", async () => {
    const responses = [createDeferred<void>(), createDeferred<void>()];
    let attempts = 0;
    api.config.use(async (previous, method, payload, signal) => {
      const result = await previous(method, payload, signal);
      if (method === "getFile") {
        responses[attempts]?.resolve();
        attempts += 1;
      }
      return result;
    });
    fixture.rejections.push(
      { error_code: 502, description: "Bad Gateway" },
      { error_code: 400, description: "Bad Request: file is temporarily unavailable" },
    );
    const bytes = await readFile(fixture.photoPath);
    const sourceFetch = async () =>
      new Response(bytes, { headers: { "content-type": "image/png" } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const acquiring = resolveMedia({
      budget: new AbortController().signal,
      ctx: context(),
      token: fixture.cfg.channels.telegram.botToken,
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
    });
    await responses[0]!.promise;
    await vi.advanceTimersByTimeAsync(1000);
    await responses[1]!.promise;
    await vi.advanceTimersByTimeAsync(2000);
    const media = await acquiring;
    expect(fixture.requests.map(({ method }) => method)).toEqual(["getFile", "getFile", "getFile"]);
    expect(await readFile(media!.path)).toEqual(bytes);
    expect(media?.fileName).toBe("original.png");
  });

  it.each([
    ["recovers from a reset socket", "ECONNRESET", 2],
    ["keeps one attempt after a header timeout", "UND_ERR_HEADERS_TIMEOUT", 1],
  ] as const)("download %s", async (_name, code, expectedDownloads) => {
    const bytes = await readFile(fixture.photoPath);
    const firstDownload = createDeferred<void>();
    let downloads = 0;
    const sourceFetch = async () => {
      downloads++;
      if (downloads === 1) {
        firstDownload.resolve();
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(`read ${code}`), { code }),
        });
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const outcome = resolveMedia({
      budget: new AbortController().signal,
      ctx: context(),
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
    }).then(
      (media) => ({ media }),
      (error: unknown) => ({ error }),
    );
    await firstDownload.promise;
    await vi.advanceTimersByTimeAsync(1000);
    const result = await outcome;
    expect(downloads).toBe(expectedDownloads);
    if (expectedDownloads === 2) {
      expect("media" in result && (await readFile(result.media!.path))).toEqual(bytes);
    } else {
      expect(result).toMatchObject({ error: { code: "fetch_failed" } });
    }
  });

  it.each(["headers", "body"])(
    "does not restart a timed-out download when the fallback resets during %s",
    async (phase) => {
      let downloads = 0;
      const sourceFetch = async () => {
        const code = ++downloads === 1 ? "ETIMEDOUT" : "ECONNRESET";
        const error = Object.assign(new Error(code), { code });
        if (downloads > 1 && phase === "body") {
          return new Response(
            new ReadableStream({ start: (controller) => controller.error(error) }),
          );
        }
        throw new TypeError("fetch failed", { cause: error });
      };
      await expect(
        resolveMedia({
          budget: new AbortController().signal,
          ctx: context(),
          token: "fixture",
          apiRoot: fixture.cfg.channels.telegram.apiRoot,
          maxBytes: 1024,
          transport: {
            fetch: sourceFetch,
            sourceFetch,
            dispatcherAttempts: [{}, {}],
            close: async () => {},
          },
        }),
      ).rejects.toMatchObject({ code: "fetch_failed" });
      expect(downloads).toBe(2);
    },
  );

  it("falls back across transport routes on download header resets without extra getFile calls", async () => {
    const bytes = await readFile(fixture.photoPath);
    const usedRoutes: string[] = [];
    const routeAttempt = (label: string) => ({
      dispatcherPolicy: {
        mode: "direct" as const,
        get connect() {
          usedRoutes.push(label);
          return {};
        },
      },
    });
    let downloads = 0;
    const sourceFetch: typeof fetch = async () => {
      downloads += 1;
      if (downloads === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    const media = await resolveMedia({
      budget: new AbortController().signal,
      ctx: context(),
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: {
        fetch: sourceFetch,
        sourceFetch,
        dispatcherAttempts: [routeAttempt("primary"), routeAttempt("fallback")],
        close: async () => {},
      },
    });
    expect(usedRoutes).toEqual(["primary", "fallback"]);
    expect(fixture.requests.map(({ method }) => method)).toEqual(["getFile"]);
    expect(await readFile(media!.path)).toEqual(bytes);
  });

  it("refreshes getFile and rotates transport routes after a mid-body socket reset", async () => {
    const bytes = await readFile(fixture.photoPath);
    let getFileCalls = 0;
    fixture.responseFor = (method) =>
      method === "getFile"
        ? { file_id: "file", file_path: `photos/file-v${++getFileCalls}.png` }
        : undefined;
    const usedRoutes: string[] = [];
    const routeAttempt = (label: string) => ({
      dispatcherPolicy: {
        mode: "direct" as const,
        get connect() {
          usedRoutes.push(label);
          return {};
        },
      },
    });
    const fetchedUrls: string[] = [];
    const sourceFetch: typeof fetch = async (input) => {
      fetchedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (fetchedUrls.length === 1) {
        const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        return new Response(
          new ReadableStream({ start: (controller) => controller.error(reset) }),
          { headers: { "content-type": "image/png" } },
        );
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    const media = await resolveMedia({
      budget: new AbortController().signal,
      ctx: context(),
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: {
        fetch: sourceFetch,
        sourceFetch,
        dispatcherAttempts: [routeAttempt("primary"), routeAttempt("fallback")],
        close: async () => {},
      },
    });
    expect(fixture.requests.map(({ method }) => method)).toEqual(["getFile", "getFile"]);
    expect(usedRoutes).toEqual(["primary", "fallback"]);
    expect(fetchedUrls.map((u) => new URL(u).pathname)).toEqual([
      "/file/botfixture/photos/file-v1.png",
      "/file/botfixture/photos/file-v2.png",
    ]);
    expect(await readFile(media!.path)).toEqual(bytes);
  });

  it("advances past the route that supplied a mid-body reset response after a header fallback", async () => {
    const bytes = await readFile(fixture.photoPath);
    const usedRoutes: string[] = [];
    const fetchedUrls: string[] = [];
    let getFileCalls = 0;
    const ctx: TelegramContext = {
      message: context().message,
      getFile: async () => {
        getFileCalls += 1;
        return {
          file_id: "file-1",
          file_unique_id: "u-1",
          file_path: `photos/file-v${getFileCalls}.png`,
        };
      },
    };
    const routeAttempt = (label: string) => ({
      dispatcherPolicy: {
        mode: "direct" as const,
        get connect() {
          usedRoutes.push(label);
          return {};
        },
      },
    });
    const sourceFetch: typeof fetch = async (input) => {
      fetchedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (fetchedUrls.length === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      }
      if (fetchedUrls.length === 2) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 4));
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          }),
          { headers: { "content-type": "image/png" } },
        );
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    const media = await resolveMedia({
      budget: new AbortController().signal,
      ctx,
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: {
        fetch: sourceFetch,
        sourceFetch,
        dispatcherAttempts: [
          routeAttempt("primary"),
          routeAttempt("fallback"),
          routeAttempt("tertiary"),
        ],
        close: async () => {},
      },
    });
    expect(getFileCalls).toBe(2);
    expect(usedRoutes).toEqual(["primary", "fallback", "tertiary"]);
    expect(fetchedUrls.map((u) => new URL(u).pathname)).toEqual([
      "/file/botfixture/photos/file-v1.png",
      "/file/botfixture/photos/file-v1.png",
      "/file/botfixture/photos/file-v2.png",
    ]);
    expect(await readFile(media!.path)).toEqual(bytes);
  });

  it("bounds total getFile lookups across download refreshes when earlier lookups need retries", async () => {
    const bytes = await readFile(fixture.photoPath);
    const usedRoutes: string[] = [];
    let getFileCalls = 0;
    const ctx: TelegramContext = {
      message: context().message,
      getFile: async () => {
        getFileCalls += 1;
        if (getFileCalls <= 2) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          });
        }
        vi.useRealTimers();
        return {
          file_id: "file-1",
          file_unique_id: "u-1",
          file_path: `photos/file-v${getFileCalls}.png`,
        };
      },
    };
    const routeAttempt = (label: string) => ({
      dispatcherPolicy: {
        mode: "direct" as const,
        get connect() {
          usedRoutes.push(label);
          return {};
        },
      },
    });
    let downloads = 0;
    const sourceFetch: typeof fetch = async () => {
      downloads += 1;
      if (downloads === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 4));
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          }),
          { headers: { "content-type": "image/png" } },
        );
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const pending = resolveMedia({
      budget: new AbortController().signal,
      ctx,
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: {
        fetch: sourceFetch,
        sourceFetch,
        dispatcherAttempts: [routeAttempt("primary"), routeAttempt("fallback")],
        close: async () => {},
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const media = await pending;
    expect(getFileCalls).toBe(3);
    expect(usedRoutes).toEqual(["primary", "fallback"]);
    expect(await readFile(media!.path)).toEqual(bytes);
  });

  it("reuses the last valid file path when a post-reset getFile refresh fails transiently", async () => {
    const bytes = await readFile(fixture.photoPath);
    const usedRoutes: string[] = [];
    const downloadUrls: string[] = [];
    const routeAttempt = (label: string) => ({
      dispatcherPolicy: {
        mode: "direct" as const,
        get connect() {
          usedRoutes.push(label);
          return {};
        },
      },
    });
    let getFileCalls = 0;
    const ctx: TelegramContext = {
      message: context().message,
      getFile: async () => {
        getFileCalls += 1;
        if (getFileCalls === 1) {
          return {
            file_id: "photo-1",
            file_unique_id: "photo-1",
            file_path: "photos/original-valid.png",
          };
        }
        throw new GrammyError(
          "Internal Server Error",
          { ok: false, error_code: 500, description: "Internal Server Error" },
          "getFile",
          {},
        );
      },
    };
    let downloads = 0;
    const sourceFetch: typeof fetch = async (input) => {
      downloads += 1;
      downloadUrls.push(String(input));
      if (downloads === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 4));
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          }),
          { headers: { "content-type": "image/png" } },
        );
      }
      return new Response(bytes, { headers: { "content-type": "image/png" } });
    };
    const media = await resolveMedia({
      budget: new AbortController().signal,
      ctx,
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: {
        fetch: sourceFetch,
        sourceFetch,
        dispatcherAttempts: [routeAttempt("primary"), routeAttempt("fallback")],
        close: async () => {},
      },
    });
    expect(getFileCalls).toBe(3);
    expect(downloads).toBe(2);
    expect(downloadUrls).toEqual([
      `${fixture.cfg.channels.telegram.apiRoot}/file/botfixture/photos/original-valid.png`,
      `${fixture.cfg.channels.telegram.apiRoot}/file/botfixture/photos/original-valid.png`,
    ]);
    expect(usedRoutes).toEqual(["primary", "fallback"]);
    expect(await readFile(media!.path)).toEqual(bytes);
  });

  it.each(["permanent", "abort"] as const)(
    "does not swallow %s post-reset getFile refresh failures",
    async (mode) => {
      const bytes = await readFile(fixture.photoPath);
      const abort = new AbortController();
      let getFileCalls = 0;
      const ctx: TelegramContext = {
        message: context().message,
        getFile: async () => {
          getFileCalls += 1;
          if (getFileCalls === 1) {
            return {
              file_id: "photo-1",
              file_unique_id: "photo-1",
              file_path: "photos/original-valid.png",
            };
          }
          if (mode === "permanent") {
            throw new GrammyError(
              "Bad Request: invalid file_id",
              { ok: false, error_code: 400, description: "Bad Request: invalid file_id" },
              "getFile",
              {},
            );
          }
          abort.abort(new DOMException("Aborted", "AbortError"));
          throw new DOMException("Aborted", "AbortError");
        },
      };
      let downloads = 0;
      const sourceFetch: typeof fetch = async () => {
        downloads += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 4));
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          }),
          { headers: { "content-type": "image/png" } },
        );
      };
      const result = await resolveMedia({
        budget: new AbortController().signal,
        abortSignal: abort.signal,
        ctx,
        token: "fixture",
        apiRoot: fixture.cfg.channels.telegram.apiRoot,
        maxBytes: 1024,
        transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
      }).then(
        (media) => ({ media }),
        (error: unknown) => ({ error }),
      );
      if (mode === "permanent") {
        expect(result).toMatchObject({ error: { code: "http_error", status: 400 } });
      } else {
        expect(result).toMatchObject({ error: { code: "fetch_failed" } });
      }
      expect(getFileCalls).toBe(2);
      expect(downloads).toBe(1);
    },
  );

  it("does not multiply getFile retries when getFile itself resets", async () => {
    let getFileCalls = 0;
    let downloadCalls = 0;
    const ctx: TelegramContext = {
      message: context().message,
      getFile: async () => {
        getFileCalls += 1;
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      },
    };
    const sourceFetch: typeof fetch = async () => {
      downloadCalls += 1;
      return new Response("ok");
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const pending = resolveMedia({
      budget: new AbortController().signal,
      ctx,
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
    }).then(
      (media) => ({ media }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(result).toMatchObject({ error: { code: "fetch_failed" } });
    expect(getFileCalls).toBe(3);
    expect(downloadCalls).toBe(0);
  });

  it("does not retry a getFile size rejection", async () => {
    fixture.rejections.push({ error_code: 400, description: "Bad Request: file is too big" });
    await expect(
      resolveMedia({
        budget: new AbortController().signal,
        ctx: context(),
        token: "fixture",
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "max_bytes", status: 400 });
    expect(fixture.requests.map(({ method }) => method)).toEqual(["getFile"]);
  });

  it.each(["retry", "shutdown", "deadline"] as const)(
    "retains Telegram flood-wait custody through %s",
    async (mode) => {
      const response = createDeferred<void>();
      api.config.use(async (previous, method, payload, signal) => {
        const result = await previous(method, payload, signal);
        if (method === "getFile" && !result.ok) {
          response.resolve();
        }
        return result;
      });
      fixture.rejections.push({
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: mode === "deadline" ? 1200 : 60 },
      });
      const abort = new AbortController();
      const budget = new AbortController();
      const bytes = await readFile(fixture.photoPath);
      const sourceFetch = async () =>
        new Response(bytes, { headers: { "content-type": "image/png" } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const acquiring = resolveMedia({
        budget: budget.signal,
        ctx: context(),
        token: "fixture",
        apiRoot: fixture.cfg.channels.telegram.apiRoot,
        maxBytes: 1024,
        abortSignal: abort.signal,
        transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
      });
      const outcome = acquiring.then(
        (media) => ({ media }),
        (error: unknown) => ({ error }),
      );
      await response.promise;
      if (mode === "retry") {
        await vi.advanceTimersByTimeAsync(59999);
        expect(fixture.requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({
          media: { contentType: "image/png" },
        });
        expect(fixture.requests).toHaveLength(2);
      } else {
        if (mode === "shutdown") {
          abort.abort();
        } else {
          budget.abort();
        }
        expect(await outcome).toMatchObject({ error: { code: "http_error", status: 429 } });
        expect(fixture.requests).toHaveLength(1);
      }
    },
  );

  it("cancels an in-progress media body rather than saving partial bytes", async () => {
    const reading = createDeferred<ReadableStreamDefaultController<Uint8Array>>();
    const abort = new AbortController();
    let downloads = 0;
    const sourceFetch: typeof fetch = async (_url, init) => {
      downloads++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([137, 80, 78, 71]));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
              once: true,
            });
            reading.resolve(controller);
          },
        }),
        { headers: { "content-type": "image/png" } },
      );
    };
    const acquiring = resolveMedia({
      budget: new AbortController().signal,
      ctx: context(),
      token: "fixture",
      apiRoot: fixture.cfg.channels.telegram.apiRoot,
      maxBytes: 1024,
      abortSignal: abort.signal,
      transport: { fetch: sourceFetch, sourceFetch, close: async () => {} },
    });
    const failure = expect(acquiring).rejects.toMatchObject({ code: "fetch_failed" });
    await reading.promise;
    abort.abort(new Error("session stopped"));
    await failure;
    expect(downloads).toBe(1);
    expect(fixture.requests.map(({ method }) => method)).toEqual(["getFile"]);
  });

  it.each(["default", "private-opt-in", "explicit-proxy"] as const)(
    "enforces private-address trust at the real fetch guard (%s)",
    async (policy) => {
      const bytes = await readFile(fixture.photoPath);
      let fetched = 0;
      const sourceFetch = async () => {
        fetched++;
        return new Response(bytes, { headers: { "content-type": "image/png" } });
      };
      const acquiring = resolveMedia({
        budget: new AbortController().signal,
        ctx: context(),
        token: "fixture",
        maxBytes: 1024,
        ...(policy === "private-opt-in" ? { dangerouslyAllowPrivateNetwork: true } : {}),
        transport: {
          fetch: sourceFetch,
          sourceFetch,
          close: async () => {},
          ...(policy === "explicit-proxy"
            ? {
                dispatcherAttempts: [
                  {
                    dispatcherPolicy: {
                      mode: "explicit-proxy" as const,
                      proxyUrl: "http://localhost:8888",
                      allowPrivateProxy: true,
                    },
                  },
                ],
              }
            : {}),
        },
      });
      if (policy === "default") {
        await expect(acquiring).rejects.toThrow(/private|blocked/i);
        expect(fetched).toBe(0);
      } else {
        const media = await acquiring;
        expect(await readFile(media!.path)).toEqual(bytes);
        expect(fetched).toBe(1);
      }
    },
  );
});

describe("Telegram downloaded image documents", () => {
  it("detects JPEG bytes in a document with generic metadata", async () => {
    const JPEG = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z",
      "base64",
    );
    const fixture = {
      bytes: JPEG,
      fileName: "upload.bin",
      mimeType: "application/octet-stream",
      contentType: "image/jpeg",
      kind: "image",
    };
    await withOpenClawTestState({ label: "telegram-image-document" }, async (state) => {
      const sourcePath = state.path(fixture.fileName);
      await writeFile(sourcePath, fixture.bytes);
      const fileId = "document-fixture";
      const ctx: TelegramContext = {
        message: {
          message_id: 1,
          date: 0,
          chat: { id: 1, type: "private", first_name: "Fixture" },
          document: {
            file_id: fileId,
            file_unique_id: fileId,
            file_name: fixture.fileName,
            mime_type: fixture.mimeType,
          },
        },
        getFile: async () => ({
          file_id: fileId,
          file_unique_id: fileId,
          file_path: sourcePath,
        }),
      };
      const result = await resolveMedia({
        budget: new AbortController().signal,
        ctx,
        token: "12345:fixture-token",
        maxBytes: 1_024,
        trustedLocalFileRoots: [state.root],
      });

      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("Expected the document to be saved");
      }
      expect(result.path).not.toBe(sourcePath);
      expect(await readFile(result.path)).toEqual(fixture.bytes);
      expect(result).toMatchObject({
        contentType: fixture.contentType,
        fileName: fixture.fileName,
        size: fixture.bytes.length,
        kind: fixture.kind,
      });
    });
  });
});
