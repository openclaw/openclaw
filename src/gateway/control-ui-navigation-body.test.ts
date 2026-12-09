import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../../ui/public/sw.js", import.meta.url), "utf8");
const url = "https://gateway.test/chat";
const html = { "Content-Type": "text/html; charset=utf-8", "Content-Length": "16" };

function worker(response: Response, cache: "hit" | "miss" | "denied" = "hit") {
  const shell = new Response("complete cached shell");
  const fetch = vi.fn(async () => response);
  const navigate = runInNewContext(source + "\nfetchNavigation;", {
    URL,
    Response,
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
    caches: {
      keys: async () => [],
      match: async () => {
        if (cache === "denied") {
          throw new Error("storage denied");
        }
        return cache === "hit" ? shell : undefined;
      },
    },
    self: {
      location: { href: "https://gateway.test/sw.js" },
      registration: { scope: "https://gateway.test/" },
      addEventListener() {},
    },
  }) as (request: Request, url: URL, sessionEntry: boolean) => Promise<Response>;
  return { shell, run: () => navigate(new Request(url), new URL(url), false) };
}

afterEach(() => vi.useRealTimers());

describe("Control UI navigation body deadline", () => {
  it("returns the original response when the body completes", async () => {
    const response = new Response("healthy document", { headers: html });
    const result = await worker(response).run();
    expect(result).toBe(response);
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe(html["Content-Type"]);
    expect(await result.text()).toBe("healthy document");
  });

  it("returns the verified shell when the body stalls", async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream({}), { headers: html });
    const fixture = worker(response);
    const result = fixture.run();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBe(fixture.shell);
  });

  it("returns the verified shell when the body errors", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([65]));
      },
      pull(controller) {
        controller.error(new Error("body interrupted"));
      },
    });
    const fixture = worker(new Response(body, { headers: html }));
    expect(await fixture.run()).toBe(fixture.shell);
  });

  it.each(["text/plain", "text/html"])("passes through an oversized %s response", async (type) => {
    const response = new Response(new ReadableStream({}), {
      headers: { "Content-Type": type, "Content-Length": "262145" },
    });
    expect(await worker(response).run()).toBe(response);
    expect(response.bodyUsed).toBe(false);
  });

  it.each(["miss", "denied"] as const)("offers Retry on a body stall with cache %s", async (cache) => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream({}), { headers: html });
    const result = worker(response, cache).run();
    await vi.advanceTimersByTimeAsync(30_000);
    const recovery = await result;
    expect(recovery.status).toBe(503);
    expect(recovery.headers.get("cache-control")).toBe("no-store");
    expect(await recovery.text()).toContain('<a href="">Retry</a>');
  });

  it("preserves the upstream 503 when no shell is available", async () => {
    const response = new Response("upstream unavailable", { status: 503 });
    expect(await worker(response, "miss").run()).toBe(response);
  });

  it("preserves native 401 recovery", async () => {
    const response = new Response("login", {
      status: 401,
      headers: { "WWW-Authenticate": "Basic" },
    });
    const result = await worker(response).run();
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toMatch(/^https:\/\/gateway\.test\/chat\?/);
    expect(response.bodyUsed).toBe(false);
  });
});
