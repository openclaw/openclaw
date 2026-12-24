/// <reference lib="esnext.array" />
import type { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createConfiguredOllamaStreamFn, createOllamaStreamFn } from "./stream.runtime.js";

type GuardedFetchCall = Parameters<typeof fetchWithSsrFGuard>[0];
const guardedFetch = vi.hoisted(() => vi.fn());
// mock-isolation: Keep HTTP and DNS access inside the synthetic stream transport.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: guardedFetch,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  guardedFetch.mockReset();
});

async function collectEvents({
  baseUrl = "http://ollama-host:11434",
  model,
  options,
  release,
}: {
  baseUrl?: string;
  model: Record<string, unknown>;
  options?: { signal: AbortSignal };
  release?: () => void;
}) {
  const stream = release
    ? createConfiguredOllamaStreamFn({
        model: { baseUrl },
        providerBaseUrl: baseUrl,
        localService: { providerId: "ollama", acquire: async () => ({ release }) },
      })
    : createOllamaStreamFn(baseUrl);
  return Array.fromAsync(
    await stream(
      {
        id: "qwen3:32b",
        api: "ollama",
        input: ["text"],
        contextWindow: 131072,
        ...model,
      } as unknown as Parameters<typeof stream>[0],
      { messages: [] },
      options,
    ),
  );
}

it("attributes only a pre-header refusal by the original unmanaged local daemon", async () => {
  const url = "http://127.0.0.1:12001";
  vi.stubEnv("http_proxy", url);
  vi.stubEnv("no_proxy", "");
  for (const scenario of [
    "direct",
    "managed",
    "cloud model",
    "wrong port",
    "wrong peer",
    "proxy",
    "redirect",
    "remote host",
    "remote model",
    "other provider",
    "cancel",
    "timeout",
  ]) {
    const abort = new AbortController();
    vi.stubEnv("OPENCLAW_PROXY_ACTIVE", scenario === "proxy" ? "1" : "0");
    guardedFetch.mockImplementation(async (request: GuardedFetchCall) => {
      if (scenario === "redirect") {
        request.onResponse?.(302);
      }
      if (scenario === "cancel") {
        abort.abort();
      }
      throw new TypeError(scenario === "timeout" ? "request timed out" : "fetch failed", {
        cause: Object.assign(new Error("connect failed"), {
          code: scenario === "timeout" ? "ETIMEDOUT" : "ECONNREFUSED",
          syscall: "connect",
          address: scenario === "wrong peer" ? "127.0.0.2" : "127.0.0.1",
          port: scenario === "wrong port" ? 11434 : 12001,
        }),
      });
    });
    const release = vi.fn();
    const [event] = await collectEvents({
      ...(scenario === "managed" ? { release } : {}),
      baseUrl: scenario === "remote host" ? "http://ollama-host:12001" : url,
      model: {
        provider: scenario === "other provider" ? "custom" : "ollama",
        id: scenario === "cloud model" ? "qwen3:cloud" : "qwen3:32b",
        remote: scenario === "remote model",
      },
      options: { signal: abort.signal },
    });
    if (scenario === "managed") {
      expect(release).toHaveBeenCalledOnce();
    }
    assert(event?.type === "error");
    expect(event.reason, scenario).toBe(scenario === "cancel" ? "aborted" : "error");
    expect(event.error.errorType, scenario).toBe(
      scenario === "direct" ? "local_daemon_connection_refused" : undefined,
    );
    if (scenario === "timeout") {
      const [remote] = await collectEvents({ model: { provider: "ollama" } });
      assert(remote?.type === "error");
      expect(event.error.errorMessage).toBe("request timed out");
      expect(event.error.errorCode).toBe(remote.error.errorCode);
    } else {
      expect(event.error.errorCode, scenario).toBe("ECONNREFUSED");
    }
  }
});
