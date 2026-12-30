/* @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { probePortalReachable } from "./portal-reachability.ts";
useMockCleanup({ unstubGlobals: true, realTimers: true });
describe("probePortalReachable", () => {
  it("accepts any settled no-cors response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ type: "opaque" });
    vi.stubGlobal("fetch", fetchMock);
    await expect(probePortalReachable("https://gateway.example.test:43123/app")).resolves.toBe(
      "reachable",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://gateway.example.test:43123/app",
      expect.objectContaining({ mode: "no-cors", signal: expect.any(AbortSignal) }),
    );
  });
  it("reports unreachable when the reachability deadline aborts the request", async () => {
    const controller = new AbortController();
    const timeoutMock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const { promise, reject } = Promise.withResolvers<never>();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        return promise;
      }),
    );
    const result = probePortalReachable("https://gateway.example.test:43123/app");
    controller.abort(new DOMException("Timed out", "TimeoutError"));
    await expect(result).resolves.toBe("unreachable");
    expect(timeoutMock).toHaveBeenCalledWith(4_000);
  });
  it.each([
    ["http://127.0.0.1:42065", "connect-src", "enforce", "blocked"],
    ["https://unrelated.example.test", "connect-src", "enforce", "unreachable"],
    ["http://127.0.0.1:42065", "img-src", "enforce", "unreachable"],
    ["http://127.0.0.1:42065", "connect-src", "report", "unreachable"],
  ] as const)(
    "classifies a delayed %s %s %s violation as %s",
    async (blockedURI, effectiveDirective, disposition, expected) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      const result = probePortalReachable("http://127.0.0.1:42065/?openclaw_portal=abc");
      await vi.runAllTimersAsync();
      document.dispatchEvent(
        Object.assign(new Event("securitypolicyviolation"), {
          blockedURI,
          effectiveDirective,
          disposition,
        }),
      );
      if (expected === "unreachable") {
        controller.abort(new DOMException("Timed out", "TimeoutError"));
      }
      await expect(result).resolves.toBe(expected);
    },
  );
});
