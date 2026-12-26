import { CODEX_APP_SERVER_AUTH_MARKER } from "openclaw/plugin-sdk/agent-runtime";
import type { ProviderFetchUsageSnapshotContext } from "openclaw/plugin-sdk/plugin-entry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readCodexAppServerUsage } from "./request.js";
import { fetchCodexAppServerUsageSnapshot } from "./usage.js";

vi.mock("./request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request.js")>()),
  readCodexAppServerUsage: vi.fn(),
}));
const readUsage = vi.mocked(readCodexAppServerUsage);
beforeEach(() => readUsage.mockReset());

function usageContext(
  overrides: Partial<ProviderFetchUsageSnapshotContext>,
): ProviderFetchUsageSnapshotContext {
  return {
    config: {},
    env: {},
    provider: "openai",
    token: CODEX_APP_SERVER_AUTH_MARKER,
    timeoutMs: 3_500,
    fetchFn: fetch,
    ...overrides,
  };
}

describe("Codex app-server provider usage", () => {
  it("contributes OpenAI usage windows for the synthetic app-server credential", async () => {
    const signal = new AbortController().signal;
    readUsage.mockResolvedValue({
      rateLimits: {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 9,
              windowDurationMins: 300,
              resetsAt: 1_700_003_600,
            },
          },
        },
      },
      accountEmail: "codex-account@example.com",
    });

    await expect(fetchCodexAppServerUsageSnapshot(usageContext({ signal }))).resolves.toEqual({
      provider: "openai",
      displayName: "OpenAI",
      windows: [{ label: "5h", usedPercent: 9, resetAt: 1_700_003_600_000 }],
      plan: undefined,
      accountEmail: "codex-account@example.com",
    });
    expect(readUsage).toHaveBeenCalledWith({
      timeoutMs: 3_500,
      signal,
      agentDir: undefined,
      config: {},
      startOptions: expect.objectContaining({
        command: "codex",
        commandSource: "managed",
      }),
    });
  });

  it("ignores ordinary OpenAI credentials", async () => {
    await expect(
      fetchCodexAppServerUsageSnapshot(usageContext({ token: "test-token-placeholder" })),
    ).resolves.toBeNull();
    expect(readUsage).not.toHaveBeenCalled();
  });

  it("binds a saved profile only when Codex directly owns the local agent-scoped process", async () => {
    readUsage.mockResolvedValue({
      rateLimits: {
        rateLimitsByLimitId: {
          codex: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300 } },
        },
      },
      accountEmail: "saved@example.com",
      resetCreditsObservedAtMs: 123_456,
    });

    const owned = await fetchCodexAppServerUsageSnapshot(
      usageContext({ authProfileId: "openai:work" }),
    );
    expect(owned).toMatchObject({
      authProfileId: "openai:work",
      accountEmail: "saved@example.com",
    });
    expect(
      (owned as Record<symbol, unknown>)[
        Symbol.for("openclaw.providerUsage.resetCreditsObservedAtMs")
      ],
    ).toBe(123_456);
    expect(Object.keys(owned ?? {})).not.toContain("resetCreditsObservedAtMs");
    expect(readUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ authProfileId: "openai:work" }),
    );

    for (const appServer of [
      { args: ["app-server", "proxy", "--sock", "/tmp/codex.sock"] },
      { homeScope: "user" as const },
      { transport: "unix" as const, homeScope: "user" as const, url: "unix:///tmp/codex.sock" },
      { transport: "websocket" as const, url: "ws://127.0.0.1:4500" },
    ]) {
      const external = await fetchCodexAppServerUsageSnapshot(
        usageContext({
          authProfileId: "openai:work",
          email: "wham@example.com",
          config: { plugins: { entries: { codex: { config: { appServer } } } } },
        }),
      );
      expect(readUsage).toHaveBeenLastCalledWith(expect.objectContaining({ authProfileId: null }));
      expect(external?.authProfileId).toBeUndefined();
      expect(external?.accountEmail).toBe("saved@example.com");

      readUsage.mockClear();
      const requiredExternal = await fetchCodexAppServerUsageSnapshot(
        usageContext({
          authProfileId: "openai:work",
          requiredAuthProfileId: "openai:work",
          config: { plugins: { entries: { codex: { config: { appServer } } } } },
        }),
      );
      expect(readUsage).not.toHaveBeenCalled();
      expect(requiredExternal).toEqual({
        provider: "openai",
        displayName: "OpenAI",
        windows: [],
        authProfileId: undefined,
      });
    }
  });
});
