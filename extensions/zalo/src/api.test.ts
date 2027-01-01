import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitForEffectPreparation } from "../../test-support/effect-preparation.test-support.js";

const effectGate = await vi.hoisted(async () =>
  (
    await import("../../test-support/effect-preparation.test-support.js")
  ).createEffectPreparationGate(),
);
// mock-isolation: Share the export-preserving factory, but keep the preparation gate suite-local.
vi.mock("openclaw/plugin-sdk/fetch-runtime", effectGate.mockRuntime);

const { resolvePinnedHostnameWithPolicyMock } = vi.hoisted(() => ({
  resolvePinnedHostnameWithPolicyMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  resolvePinnedHostnameWithPolicy: (...args: unknown[]) =>
    resolvePinnedHostnameWithPolicyMock(...args),
}));

import {
  callZaloApi,
  deleteWebhook,
  getMe,
  getUpdates,
  getWebhookInfo,
  sendChatAction,
  sendMessage,
  sendPhoto,
  type ZaloFetch,
} from "./api.js";
import { ZALO_DEFAULT_REQUEST_TIMEOUT_MS, ZALO_SEND_PHOTO_REQUEST_TIMEOUT_MS } from "./timeouts.js";

const ZALO_JSON_CAP_BYTES = 16 * 1024 * 1024;

function oversizedZaloJsonResponse(onCancel: () => void): Response {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(ZALO_JSON_CAP_BYTES + 1));
      },
      cancel() {
        onCancel();
      },
    }),
    { headers: { "content-type": "application/json" }, status: 200 },
  );
  Object.defineProperty(response, "json", {
    value: async () => {
      throw new Error("unbounded json reader was used");
    },
  });
  return response;
}

function signalAbortedZaloJsonResponse(signal: AbortSignal, onAbort: () => void): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const abortBody = () => {
          onAbort();
          controller.error(new Error("zalo body aborted"));
        };
        if (signal.aborted) {
          abortBody();
          return;
        }
        signal.addEventListener("abort", abortBody, { once: true });
      },
      async pull() {
        await new Promise<void>(() => {});
      },
    }),
    { headers: { "content-type": "application/json" }, status: 200 },
  );
}

function createOkFetcher() {
  return vi.fn<ZaloFetch>(async () => new Response(JSON.stringify({ ok: true, result: {} })));
}

describe("Zalo API request methods", () => {
  it.each([false, true])(
    "rechecks the send caller after effect preparation (retired=%s)",
    async (retired) => {
      const preparing = createDeferred();
      const prepared = createDeferred();
      const dispatched = createDeferred();
      const response = createDeferred<Response>();
      const caller = new AbortController();
      const failure = new Error("Zalo caller retired");
      effectGate.prepare = async () => {
        preparing.resolve();
        await prepared.promise;
      };
      const fetch = vi.fn<ZaloFetch>(() => {
        dispatched.resolve();
        return response.promise;
      });
      const sending = callZaloApi(
        "sendMessage",
        "test-token",
        { chat_id: "chat-123", text: "hello" },
        {
          fetch,
          assertDirectAdapterHandoff: () => caller.signal.throwIfAborted(),
        },
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await waitForEffectPreparation(preparing.promise, dispatched.promise);
        expect(fetch).not.toHaveBeenCalled();
        if (retired) {
          caller.abort(failure);
        }
        prepared.resolve();
        if (!retired) {
          await dispatched.promise;
          caller.abort(failure);
        }
        response.resolve(Response.json({ ok: true, result: { message_id: "sent-1" } }));
        expect(await sending).toEqual(
          retired ? { error: failure } : { value: { ok: true, result: { message_id: "sent-1" } } },
        );
        expect(fetch).toHaveBeenCalledTimes(retired ? 0 : 1);
      } finally {
        prepared.resolve();
        response.resolve(Response.json({ ok: true, result: {} }));
        await sending;
        effectGate.prepare = undefined;
      }
    },
  );

  beforeEach(() => {
    vi.unstubAllEnvs();
    resolvePinnedHostnameWithPolicyMock.mockReset();
    resolvePinnedHostnameWithPolicyMock.mockResolvedValue({
      hostname: "example.com",
      addresses: ["93.184.216.34"],
      lookup: vi.fn(),
    });
  });

  it.each([
    ["rejects an empty ZALO_API_URL", "   ", "ZALO_API_URL must not be empty."],
    [
      "rejects invalid alternate API URLs",
      "file:///tmp/zalo",
      "ZALO_API_URL must use http:// or https://.",
    ],
    [
      "rejects an API root with URL suffix components: https://proxy.example/zalo#provider",
      "https://proxy.example/zalo#provider",
      "ZALO_API_URL must not include a query string or fragment.",
    ],
  ] as const)("%s", async (_name, apiUrl, expectedError) => {
    vi.stubEnv("ZALO_API_URL", apiUrl);

    await expect(
      callZaloApi("getMe", "test-token", undefined, { fetch: createOkFetcher() }),
    ).rejects.toThrow(expectedError);
  });

  it.each([
    ["getWebhookInfo", getWebhookInfo],
    ["deleteWebhook", deleteWebhook],
  ] as const)("uses POST for %s", async (_method, run) => {
    const fetcher = createOkFetcher();
    await run("test-token", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const init = expectDefined(fetcher.mock.calls[0]?.[1], "Zalo request init");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });

  it.each([undefined, 1_000, 55_000])(
    "keeps the total send deadline active across headers and a stalled response body (%s)",
    async (timeoutMs) => {
      vi.useFakeTimers();
      try {
        let bodyAborted = false;
        const fetcher = vi.fn<ZaloFetch>(async (_input, init) => {
          const signal = init?.signal;
          if (!(signal instanceof AbortSignal)) {
            throw new Error("expected Zalo request abort signal");
          }
          if (timeoutMs !== undefined) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, timeoutMs / 2);
            });
          }
          return signalAbortedZaloJsonResponse(signal, () => {
            bodyAborted = true;
          });
        });

        const promise = sendMessage(
          "test-token",
          {
            chat_id: "chat-123",
            text: "hello",
          },
          fetcher,
          undefined,
          timeoutMs === undefined
            ? undefined
            : { timeouts: { "plugin.zalo.api-request": timeoutMs } },
        );
        const rejected = expect(promise).rejects.toThrow("zalo body aborted");

        await vi.advanceTimersByTimeAsync((timeoutMs ?? ZALO_DEFAULT_REQUEST_TIMEOUT_MS) - 1);
        expect(bodyAborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        await rejected;
        const [, init] = expectDefined(fetcher.mock.calls[0], "Zalo send request");
        if (!init?.signal) {
          throw new Error("expected Zalo send request abort signal");
        }
        expect(init.signal.aborted).toBe(true);
        expect(bodyAborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("caps oversized sendChatAction timeouts before scheduling the timer", async () => {
    using setTimeoutMock = vi.spyOn(globalThis, "setTimeout");
    const fetcher = createOkFetcher();

    await sendChatAction(
      "test-token",
      {
        chat_id: "chat-123",
        action: "typing",
      },
      fetcher,
      MAX_TIMER_TIMEOUT_MS + 1_000_000,
    );

    expect(setTimeoutMock).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);
  });

  it.each([
    [undefined, undefined, undefined, 30, 35_000],
    [undefined, 120_500, 1500, 121, 122_500],
    [undefined, 2400, 400, 3, 3400],
    [45, 500, undefined, 45, 50_000],
  ] as const)(
    "keeps the wire long poll and client request timeout aligned (%s/%s/%s)",
    async (timeout, configured, grace, expectedSec, expectedMs) => {
      using setTimeoutMock = vi.spyOn(globalThis, "setTimeout");
      const fetcher = createOkFetcher();

      const timeouts: Record<string, number> = {};
      if (configured !== undefined) {
        timeouts["plugin.zalo.long-poll"] = configured;
      }
      if (grace !== undefined) {
        timeouts["plugin.zalo.long-poll-grace"] = grace;
      }
      await getUpdates("test-token", { timeout, cfg: { timeouts } }, fetcher);

      expect(setTimeoutMock).toHaveBeenCalledWith(expect.any(Function), expectedMs);
      const [, init] = expectDefined(fetcher.mock.calls[0], "Zalo getUpdates request");
      expect(init?.body).toBe(JSON.stringify({ timeout: String(expectedSec) }));
    },
  );

  it("keeps URL-only photo sends past the default and bounds the media window", async () => {
    vi.useFakeTimers();
    try {
      let requestSignal: AbortSignal | undefined;
      const fetcher = vi.fn<ZaloFetch>(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init?.signal ?? undefined;
            requestSignal?.addEventListener("abort", () => reject(new Error("photo aborted")), {
              once: true,
            });
          }),
      );

      const promise = sendPhoto(
        "test-token",
        {
          chat_id: "chat-123",
          photo: "https://example.com/image.png",
        },
        fetcher,
      );
      await vi.advanceTimersByTimeAsync(ZALO_DEFAULT_REQUEST_TIMEOUT_MS);
      expect(requestSignal?.aborted).toBe(false);

      const rejected = expect(promise).rejects.toThrow("photo aborted");
      await vi.advanceTimersByTimeAsync(
        ZALO_SEND_PHOTO_REQUEST_TIMEOUT_MS - ZALO_DEFAULT_REQUEST_TIMEOUT_MS,
      );
      await rejected;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks private-network photo URLs before they reach the Zalo API", async () => {
    const fetcher = createOkFetcher();
    resolvePinnedHostnameWithPolicyMock.mockRejectedValueOnce(
      new Error("Blocked hostname or private/internal/special-use IP address"),
    );

    await expect(
      sendPhoto(
        "test-token",
        {
          chat_id: "chat-123",
          photo: "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
        },
        fetcher,
      ),
    ).rejects.toThrow("Blocked hostname or private/internal/special-use IP address");

    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["rejects non-http photo URLs", "file:///etc/passwd", "Zalo photo URL must use HTTP or HTTPS"],
    [
      "rejects non-URL strings",
      "not a url",
      "Zalo photo URL must be an absolute HTTP or HTTPS URL",
    ],
  ] as const)("%s", async (_name, photo, expectedError) => {
    const fetcher = createOkFetcher();

    await expect(
      sendPhoto(
        "test-token",
        {
          chat_id: "chat-123",
          photo,
        },
        fetcher,
      ),
    ).rejects.toThrow(expectedError);

    expect(resolvePinnedHostnameWithPolicyMock).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("bounds oversized getMe JSON responses and cancels the stream", async () => {
    let cancelCount = 0;
    const fetcher = vi.fn<ZaloFetch>(async () =>
      oversizedZaloJsonResponse(() => {
        cancelCount += 1;
      }),
    );

    await expect(getMe("test-token", undefined, fetcher)).rejects.toThrow(
      "zalo.getMe: JSON response exceeds 16777216 bytes",
    );
    expect(cancelCount).toBe(1);
  });
});
