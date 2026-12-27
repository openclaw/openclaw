import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConfig } from "../runtime-api.js";

const hostMockState = vi.hoisted(() => ({
  stall: null as "bot" | "graph" | null,
  tokenError: null as Error | null,
  token: "token",
  delegatedTokenAccountId: undefined as string | null | undefined,
  delegatedTokens: undefined as ReturnType<typeof delegatedTokens> | undefined,
}));

vi.mock("@microsoft/teams.apps", () => ({
  App: class {
    tokenProvider = {
      getAppToken: async (scope: string) => {
        if (hostMockState.tokenError) {
          throw hostMockState.tokenError;
        }
        const kind = scope === "https://graph.microsoft.com/.default" ? "graph" : "bot";
        if (hostMockState.stall === kind) {
          return await new Promise<never>(() => {});
        }
        return { toString: () => hostMockState.token };
      },
    };
  },
  ExpressAdapter: vi.fn(),
}));

vi.mock("@microsoft/teams.api", () => ({
  Client: function Client() {},
  cloudFromName: () => ({
    botScope: "https://api.botframework.com/.default",
    graphScope: "https://graph.microsoft.com/.default",
  }),
}));

vi.mock("./delegated-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delegated-state.js")>()),
  loadMSTeamsDelegatedTokens: async (accountId?: string | null) => {
    hostMockState.delegatedTokenAccountId = accountId;
    return hostMockState.delegatedTokens;
  },
}));

import { probeMSTeams } from "./probe.js";
import { MSTEAMS_REQUEST_TIMEOUT_MS } from "./request-timeout.js";

const config = (overrides: Partial<MSTeamsConfig> = {}): MSTeamsConfig => ({
  enabled: true,
  appId: "app",
  appPassword: "pw",
  tenantId: "tenant",
  ...overrides,
});
const delegatedTokens = () => ({
  accessToken: "delegated-token",
  refreshToken: "refresh-token",
  expiresAt: Date.parse("2030-01-01T00:00:00.000Z"),
  scopes: ["ChatMessage.Send"],
  userPrincipalName: "user@example.com",
});

describe("msteams probe", () => {
  beforeEach(() => {
    hostMockState.stall = null;
    hostMockState.tokenError = null;
    hostMockState.token = "token";
    hostMockState.delegatedTokenAccountId = undefined;
    hostMockState.delegatedTokens = undefined;
    vi.stubEnv("MSTEAMS_APP_ID", "");
    vi.stubEnv("MSTEAMS_APP_PASSWORD", "");
    vi.stubEnv("MSTEAMS_TENANT_ID", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (vi.isFakeTimers()) {
      vi.useRealTimers();
    }
  });

  it("returns an error when credentials are missing", async () => {
    await expect(probeMSTeams({ enabled: true })).resolves.toEqual({
      ok: false,
      error: "missing credentials (appId, appPassword, tenantId)",
    });
  });

  it("does not use default env credentials when probing a named account", async () => {
    vi.stubEnv("MSTEAMS_APP_ID", "default-env-app");
    vi.stubEnv("MSTEAMS_APP_PASSWORD", "default-env-password");
    vi.stubEnv("MSTEAMS_TENANT_ID", "default-env-tenant");
    const cfg = { enabled: true, tenantId: "tenant" } satisfies MSTeamsConfig;

    await expect(probeMSTeams(cfg, { accountId: "support" })).resolves.toEqual({
      ok: false,
      error: "missing credentials (appId, appPassword, tenantId)",
    });
  });

  it("validates credentials by acquiring a token", async () => {
    await expect(probeMSTeams(config())).resolves.toEqual({
      ok: true,
      appId: "app",
      graph: { ok: true, roles: undefined, scopes: undefined },
    });
  });

  it("reports Graph permissions from an unpadded base64url token payload", async () => {
    const payload = Buffer.from(
      JSON.stringify({ roles: ["Chat.Read.All"], scp: "Chat.Read User.Read", name: "\uffff" }),
    ).toString("base64url");
    hostMockState.token = `header.${payload}.signature`;

    await expect(probeMSTeams(config())).resolves.toMatchObject({
      ok: true,
      graph: { ok: true, roles: ["Chat.Read.All"], scopes: ["Chat.Read", "User.Read"] },
    });
  });

  it("returns a helpful error when token acquisition fails", async () => {
    hostMockState.tokenError = new Error("bad creds");
    await expect(probeMSTeams(config())).resolves.toEqual({
      ok: false,
      appId: "app",
      error: "bad creds",
    });
  });

  it.each([true, false])("delegated tokens: invalidClock=%s", async (invalidClock) => {
    const nowSpy = invalidClock ? vi.spyOn(Date, "now").mockReturnValue(Number.NaN) : undefined;
    hostMockState.delegatedTokens = delegatedTokens();
    try {
      await expect(
        probeMSTeams(config({ delegatedAuth: { enabled: true } }), {
          accountId: invalidClock ? undefined : "support",
        }),
      ).resolves.toEqual({
        ok: true,
        appId: "app",
        graph: { ok: true, roles: undefined, scopes: undefined },
        delegatedAuth: {
          ok: !invalidClock,
          scopes: ["ChatMessage.Send"],
          userPrincipalName: "user@example.com",
          ...(invalidClock ? { error: "token expired (will auto-refresh on next use)" } : {}),
        },
      });
      expect(hostMockState.delegatedTokenAccountId).toBe(invalidClock ? "default" : "support");
    } finally {
      nowSpy?.mockRestore();
    }
  });

  const deadlineConfig = config({
    appId: "app-id",
    appPassword: "test-app-password",
    tenantId: "tenant-id",
  });

  it("prefers the caller's probe budget over the configured token request deadline", async () => {
    hostMockState.stall = "bot";
    vi.useFakeTimers();
    const result = probeMSTeams(deadlineConfig, {
      timeoutMs: 50,
      timeouts: { "plugin.msteams.request": 90_000 },
    });
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: "MS Teams Bot Framework token check timed out after 50ms",
    });
  });

  it.each([75, 90_000])(
    "applies a %i ms request budget to a stalled bot probe",
    async (timeoutMs) => {
      hostMockState.stall = "bot";
      vi.useFakeTimers();
      const result = probeMSTeams(deadlineConfig, {
        timeouts: { "plugin.msteams.request": timeoutMs },
      });
      const settled = vi.fn();
      void result.then(settled);
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({
        ok: false,
        error: `MS Teams Bot Framework token check timed out after ${timeoutMs}ms`,
      });
    },
  );

  it.each([
    {
      stalled: "bot" as const,
      expected: {
        ok: false,
        appId: "app-id",
        error: `MS Teams Bot Framework token check timed out after ${MSTEAMS_REQUEST_TIMEOUT_MS}ms`,
      },
    },
    {
      stalled: "graph" as const,
      expected: {
        ok: true,
        appId: "app-id",
        graph: {
          ok: false,
          error: `MS Teams Graph token check timed out after ${MSTEAMS_REQUEST_TIMEOUT_MS}ms`,
        },
      },
    },
  ])("bounds stalled $stalled token acquisition", async ({ stalled, expected }) => {
    hostMockState.stall = stalled;
    hostMockState.token = "test-token";
    vi.useFakeTimers();

    const result = expect(probeMSTeams(deadlineConfig)).resolves.toEqual(expected);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(MSTEAMS_REQUEST_TIMEOUT_MS);

    await result;
  });
});
