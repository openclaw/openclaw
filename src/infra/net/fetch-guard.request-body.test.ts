import { expect, it, vi } from "vitest";
import { fetchWithSsrFGuard, guardedFetchPreservedRequestBody } from "./fetch-guard.js";

it("dispatches fresh bytes from an immutable Blob across redirects and retries", async () => {
  const payload = '{"message":"retained 🦞 request"}';
  const body = new Blob([payload], { type: "application/json" });
  const sent: Uint8Array[] = [];
  const statuses = [307, 429, 307, 200];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.body).toBeInstanceOf(Uint8Array);
    if (!(init?.body instanceof Uint8Array)) {
      throw new Error("expected a byte body without a native Blob stream reader");
    }
    expect(new TextDecoder().decode(init.body)).toBe(payload);
    expect(sent).not.toContain(init.body);
    expect(new Headers(init.headers).get("content-length")).toBe(String(body.size));
    expect(new Headers(init.headers).get("content-type")).toBe(body.type);
    sent.push(init.body);
    init.body.fill(0);
    const status = statuses.shift()!;
    return new Response(null, {
      status,
      ...(status === 307 ? { headers: { location: "/next" } } : {}),
    });
  });

  for (const expectedStatus of [429, 200]) {
    const result = await fetchWithSsrFGuard({
      url: "https://public.example/start",
      fetchImpl,
      capture: false,
      init: { method: "POST", body },
    });
    try {
      expect(result.response.status).toBe(expectedStatus);
      expect(guardedFetchPreservedRequestBody(result)).toBe(true);
      expect(guardedFetchPreservedRequestBody(result, true)).toBe(false);
    } finally {
      await result.release();
    }
  }
  expect(fetchImpl).toHaveBeenCalledTimes(4);

  // nosemgrep: security.opengrep.ghsa-p536-vvpp-9mc8.openclaw.web-fetch-or-media-unbounded-response-read
  expect(await body.text()).toBe(payload);
});

it.each([
  { redirect: 303, location: "/start", method: "GET", preserved: false },
  { redirect: 307, location: "/next", method: "POST", preserved: true },
  { redirect: 308, location: "/next", method: "POST", preserved: true },
] as const)("reports body continuity after a $redirect redirect", async (entry) => {
  const body = '{"messages":[]}';
  const result = await fetchWithSsrFGuard({
    url: "https://public.example/start",
    fetchImpl: vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: entry.redirect,
          headers: { location: entry.location },
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        expect(init?.method).toBe(entry.method);
        expect(init?.body).toBe(entry.preserved ? body : undefined);
        return new Response(null, { status: 422 });
      }),
    capture: false,
    init: { method: "POST", body },
  });
  try {
    expect(result.response.status).toBe(422);
    expect(result.finalUrl).toBe(new URL(entry.location, "https://public.example/start").href);
    expect(guardedFetchPreservedRequestBody(result)).toBe(entry.preserved);
    expect(guardedFetchPreservedRequestBody(result, true)).toBe(false);
  } finally {
    await result.release();
  }
});

it.each([false, true])(
  "reports a direct body only when the underlying response was not redirected (%s)",
  async (redirected) => {
    const response = new Response(null, { status: 422 });
    Object.defineProperty(response, "redirected", { value: redirected });
    const result = await fetchWithSsrFGuard({
      url: "https://public.example/start",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
      capture: false,
      init: { method: "POST", body: '{"messages":[]}' },
    });
    try {
      expect(guardedFetchPreservedRequestBody(result)).toBe(!redirected);
      expect(guardedFetchPreservedRequestBody(result, true)).toBe(!redirected);
    } finally {
      await result.release();
    }
  },
);
