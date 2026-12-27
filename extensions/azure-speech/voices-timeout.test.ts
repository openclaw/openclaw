import { expectDefined } from "@openclaw/normalization-core";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAzureSpeechProvider } from "./speech-provider.js";

describe("listAzureSpeechVoices timeout", () => {
  const originalFetch = globalThis.fetch;
  const listVoices = expectDefined(
    buildAzureSpeechProvider().listVoices,
    "Azure voice-list provider",
  );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: "per call",
      options: { timeoutMs: 100, cfg: { timeouts: { "plugin.azure-speech.voice-list": 200 } } },
      deadlineMs: 100,
    },
    {
      name: "shorter",
      options: { cfg: { timeouts: { "plugin.azure-speech.voice-list": 75 } } },
      deadlineMs: 75,
    },
    {
      name: "longer",
      options: { cfg: { timeouts: { "plugin.azure-speech.voice-list": 42_000 } } },
      deadlineMs: 42_000,
    },
    {
      name: "invalid",
      options: { cfg: { timeouts: { "plugin.azure-speech.voice-list": -1 } } },
      deadlineMs: 30_000,
    },
    { name: "default", options: {}, deadlineMs: 30_000 },
  ])(
    "aborts a hanging voice list request within the $name timeout",
    async ({ options, deadlineMs }) => {
      let requestCount = 0;
      let requestSignal: AbortSignal | undefined;
      const cleanupController = new AbortController();
      const { promise: requestReceived, resolve: notifyRequest } = Promise.withResolvers<void>();
      await withServer(
        (_request, _response) => {
          requestCount += 1;
          notifyRequest();
        },
        async (baseUrl) => {
          vi.stubGlobal(
            "fetch",
            vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
              requestSignal = init?.signal ?? undefined;
              if (!requestSignal) {
                throw new Error("guarded fetch did not pass an abort signal");
              }
              return await originalFetch(`${baseUrl}/cognitiveservices/voices/list`, {
                ...init,
                signal: AbortSignal.any([requestSignal, cleanupController.signal]),
              });
            }) as unknown as typeof globalThis.fetch,
          );

          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const request = listVoices({
            apiKey: "not-a-real",
            baseUrl: "https://custom.example.com",
            ...options,
          });
          try {
            await Promise.race([requestReceived, request]);
            expect(requestCount).toBe(1);
            await vi.advanceTimersByTimeAsync(deadlineMs - 1);
            expect(requestSignal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(requestSignal?.aborted).toBe(true);
            await expect(request).rejects.toThrow(/aborted|timeout|timed out/i);
          } finally {
            cleanupController.abort();
            await request.catch(() => undefined);
            vi.useRealTimers();
          }
        },
      );
    },
  );
});
