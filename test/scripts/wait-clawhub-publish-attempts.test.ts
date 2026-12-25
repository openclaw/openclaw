import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitForClawHubPublishAttempts } from "../../scripts/wait-clawhub-publish-attempts.mts";

const MINUTE_MS = 60_000;
const alpha = {
  name: "@openclaw/alpha",
  version: "2026.12.21-beta.2",
  publicationStatus: "pending",
  attemptId: "attempt_alpha",
};
const beta = { ...alpha, name: "@openclaw/beta", attemptId: "attempt_beta" };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function createRegistry(respond: (attemptId: string, elapsedMs: number) => Response) {
  let elapsedMs = 0;
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe("https://clawhub.example");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token");
    requests.push(url.pathname);
    return respond(url.pathname.split("/").at(-1) ?? "", elapsedMs);
  };
  return {
    requests,
    elapsed: () => elapsedMs,
    options: {
      registry: "https://clawhub.example",
      token: "test-token",
      fetchImpl,
      now: () => elapsedMs,
      sleep: async (milliseconds: number) => {
        elapsedMs += milliseconds;
      },
    },
  };
}

function attempt(receipt: typeof alpha, publicationStatus: string, extra = {}) {
  const { name, version, attemptId } = receipt;
  return Response.json({ name, version, attemptId, publicationStatus, ...extra });
}

it("waits through a long scan and transient read failures until publication", async () => {
  const registry = createRegistry((_id, elapsedMs) => {
    if (elapsedMs === 0) {
      return new Response("unavailable", { status: 503 });
    }
    return attempt(alpha, elapsedMs < 20 * MINUTE_MS ? "pending" : "published");
  });
  await waitForClawHubPublishAttempts([alpha], registry.options);
  expect(registry.elapsed()).toBe(20 * MINUTE_MS);
});

it("bounds the wait across every package that stays pending", async () => {
  const registry = createRegistry((id) =>
    attempt(id === alpha.attemptId ? alpha : beta, "pending"),
  );
  const failure = waitForClawHubPublishAttempts([alpha, beta], registry.options);
  await expect(failure).rejects.toThrow(
    /alpha@.* is still pending .*Retry readback, not publication\.\n.*beta@.* is still pending/u,
  );
  expect(registry.elapsed()).toBe(30 * MINUTE_MS);
});

it.each([true, false])(
  "preserves only a confirmed pending state after a transient last poll (%s)",
  async (confirmed) => {
    const registry = createRegistry((_id, elapsed) =>
      confirmed && elapsed < 30 * MINUTE_MS
        ? attempt(alpha, "pending")
        : new Response(null, { status: 503 }),
    );
    await expect(waitForClawHubPublishAttempts([alpha], registry.options)).rejects.toThrow(
      confirmed ? "last confirmed: pending" : "last read: HTTP 503",
    );
  },
);

it("does not replace a terminal rejection with a prior pending state", async () => {
  const registry = createRegistry((_id, elapsed) =>
    attempt(alpha, elapsed === 0 ? "pending" : "blocked"),
  );
  await expect(waitForClawHubPublishAttempts([alpha], registry.options)).rejects.toThrow(
    "ClawHub publication blocked",
  );
});

it.each(["blocked", "failed", "expired"])(
  "reports a %s publication immediately and still checks the other packages",
  async (status) => {
    const registry = createRegistry((id) =>
      id === alpha.attemptId
        ? attempt(alpha, status, { error: "scan verdict" })
        : attempt(beta, "published"),
    );
    await expect(waitForClawHubPublishAttempts([alpha, beta], registry.options)).rejects.toThrow(
      `ClawHub publication ${status} for @openclaw/alpha@2026.12.21-beta.2: "scan verdict".`,
    );
    expect(registry.elapsed()).toBe(0);
    expect(registry.requests).toHaveLength(2);
  },
);

it.each([
  ["a denied read", () => new Response("Not found", { status: 404 }), "returned HTTP 404"],
  [
    "another attempt",
    () => attempt(beta, "published"),
    "returned a different publish attempt for @openclaw/alpha",
  ],
])("rejects %s without waiting", async (_name, respond, message) => {
  const registry = createRegistry(respond);
  await expect(waitForClawHubPublishAttempts([alpha], registry.options)).rejects.toThrow(message);
  expect(registry.elapsed()).toBe(0);
});

it("skips a release that was already public", async () => {
  const registry = createRegistry(() => attempt(alpha, "published"));
  await waitForClawHubPublishAttempts(
    [{ ...alpha, publicationStatus: "published" }],
    registry.options,
  );
  expect(registry.requests).toEqual([]);
});
