import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./client-fetch.auth.test-support.js";

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());
const browserControlUrl = "http://127.0.0.1:18791/ok";

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (...args: unknown[]) => fetchWithSsrFGuardMock(...args),
  };
});

const { fetchBrowserJson } = await import("./client-fetch.js");
const { browserAct } = await import("./client-actions.js");

describe("fetchBrowserJson timeout forwarding", () => {
  beforeEach(() => fetchWithSsrFGuardMock.mockReset());

  it("identifies a request deadline without claiming the service is unreachable", async () => {
    fetchWithSsrFGuardMock.mockRejectedValueOnce(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );

    const request = fetchBrowserJson(browserControlUrl, { timeoutMs: 1_500 });

    await expect(request).rejects.toThrow("Browser control request timed out after 1500ms");
    await expect(request).rejects.toThrow("may still be running or may have finished");
    await expect(request).rejects.toThrow("Check the page state before repeating it");
    await expect(request).rejects.toThrow("If every browser request times out:");
    await expect(request).rejects.toThrow("timeoutMs");
    await expect(request).rejects.not.toThrow("Retry the browser tool once");
    await expect(request).rejects.not.toThrow(/Can't reach|currently unavailable/);
  });

  it("does not advise repeating a click whose outcome is unknown", async () => {
    const effects: string[] = [];
    fetchWithSsrFGuardMock.mockImplementationOnce(async ({ init }: { init: RequestInit }) => {
      if (typeof init.body !== "string") {
        throw new Error("Expected a serialized click request");
      }
      const payload: unknown = JSON.parse(init.body);
      expect(payload).toMatchObject({ kind: "click" });
      effects.push("click");
      throw new DOMException("request deadline", "TimeoutError");
    });

    const request = browserAct(
      "http://127.0.0.1:18791",
      { kind: "click", ref: "fixture" },
      { timeoutMs: 1500 },
    );

    await expect(request).rejects.toThrow("may still be running or may have finished");
    await expect(request).rejects.toThrow("Check the page state before repeating it");
    await expect(request).rejects.not.toThrow("Retry the browser tool once");
    expect(effects).toEqual(["click"]);
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
  });

  it("does not append a retry hint to a relayed deadline notice", async () => {
    const message =
      "The operation may still be running or may have finished. Check the page state before repeating it. If the action accepts timeoutMs, increase it to allow a longer wait.";
    fetchWithSsrFGuardMock.mockResolvedValueOnce({
      response: Response.json({ error: message }, { status: 500 }),
      release: async () => {},
    });
    await expect(fetchBrowserJson(browserControlUrl)).rejects.toMatchObject({ message });
  });

  it("forwards the caller-provided timeout to the guarded fetch", async () => {
    const init = { timeoutMs: 1_500, signal: new AbortController().signal };
    const expectedTimeoutMs = 1_500;
    fetchWithSsrFGuardMock.mockResolvedValueOnce({
      response: Response.json({ ok: true }),
      finalUrl: browserControlUrl,
      release: async () => {},
    });

    await fetchBrowserJson(browserControlUrl, init);

    expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: browserControlUrl,
        timeoutMs: expectedTimeoutMs,
        init: expect.objectContaining({ signal: init.signal }),
        auditContext: "browser-control-client",
        policy: { allowPrivateNetwork: true },
      }),
    );
  });
});

afterEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  vi.restoreAllMocks();
});

describe("fetchBrowserJson rate-limit body cancel", () => {
  it.each(["pending", "rejected"])(
    "rejects promptly when body cancellation is %s",
    async (state) => {
      let cancelStarted = false;
      const release = vi.fn(async () => {});
      fetchWithSsrFGuardMock.mockResolvedValueOnce({
        response: new Response(
          new ReadableStream({
            cancel: () => {
              cancelStarted = true;
              return state === "pending"
                ? new Promise<void>(() => {})
                : Promise.reject(new Error("cancellation failed"));
            },
          }),
          { status: 429 },
        ),
        release,
      });

      await expect(fetchBrowserJson("http://127.0.0.1:18791/ok")).rejects.toThrow(
        /rate[ -]?limit/i,
      );
      expect(cancelStarted).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    },
  );
});
