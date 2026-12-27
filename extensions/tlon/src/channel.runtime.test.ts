import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "./urbit/auth.js";
import { urbitFetch } from "./urbit/fetch.js";

// mock-isolation: Supply login outcomes without creating real Urbit sessions.
vi.mock("./urbit/auth.js", () => ({ authenticate: vi.fn() }));

// mock-isolation: Inspect runtime requests without making network calls.
vi.mock("./urbit/fetch.js", () => ({ urbitFetch: vi.fn() }));

import { probeTlonAccount, tlonRuntimeOutbound } from "./channel.runtime.js";

const account = {
  accountId: "default",
  configured: true,
  ship: "~zod",
  url: "https://example.com",
  code: "sample-code",
} as never;

const sendText = tlonRuntimeOutbound.sendText;
if (!sendText) {
  throw new Error("Tlon runtime outbound sendText is unavailable");
}

describe("tlonRuntimeOutbound", () => {
  it.each([
    {
      name: "all default account fields",
      cfg: { channels: { tlon: {} } },
      accountId: "default",
      expected: "Tlon account default not configured (missing ship, url, code)",
    },
    {
      name: "one inherited named account field",
      cfg: {
        channels: {
          tlon: { ship: "~zod", url: "https://example.com", accounts: { work: { code: "" } } },
        },
      },
      accountId: "work",
      expected: "Tlon account work not configured (missing code)",
    },
  ])("reports $name when outbound setup is incomplete", async ({ cfg, accountId, expected }) => {
    await expect(sendText({ cfg, to: "~sampel-palnet", text: "hello", accountId })).rejects.toThrow(
      expected,
    );
  });
});

describe("probeTlonAccount", () => {
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    vi.mocked(authenticate).mockReset().mockResolvedValue("urbauth-~zod=fake-cookie");
    vi.mocked(urbitFetch).mockReset();
  });

  it.each([
    {
      status: 200,
      configured: undefined,
      caller: undefined,
      expectedRequestMs: 30_000,
      expected: { ok: true },
    },
    {
      status: 200,
      configured: 45_000,
      caller: undefined,
      expectedRequestMs: 45_000,
      expected: { ok: true },
    },
    { status: 200, configured: 800, caller: 0, expectedRequestMs: 800, expected: { ok: true } },
    { status: 200, configured: 500, caller: 1500, expectedRequestMs: 1500, expected: { ok: true } },
    {
      status: 503,
      configured: -1,
      caller: undefined,
      expectedRequestMs: 30_000,
      expected: { ok: false, error: "Name request failed: 503" },
    },
  ])(
    "uses a $expectedRequestMs ms name request and releases the $status response",
    async ({ status, configured, caller, expectedRequestMs, expected }) => {
      const release = vi.fn(async () => {});
      vi.mocked(urbitFetch).mockResolvedValue({
        response: new Response(null, { status }),
        release,
        finalUrl: "https://example.com/~/name",
        refreshTimeout: vi.fn(),
      });

      const cfg =
        configured === undefined
          ? undefined
          : { timeouts: { "plugin.tlon.probe-name": configured } };
      await expect(probeTlonAccount(account, caller, cfg)).resolves.toEqual({
        ...expected,
        elapsedMs: expect.any(Number),
      });

      expect(vi.mocked(urbitFetch).mock.lastCall?.[0].timeoutMs).toBe(expectedRequestMs);
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("honors the status adapter timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(authenticate).mockReturnValueOnce(new Promise(() => {}));

    const pending = probeTlonAccount(account, 50);
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toEqual({ ok: false, error: "timeout", elapsedMs: 50 });
  });
});
