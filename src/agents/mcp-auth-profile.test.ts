import type { FetchLike } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectPartialCall } from "../test-utils/expect-partial-call.js";
import {
  isSessionMcpReadOnlyProbeUnavailableError,
  runInSessionMcpReadOnlyProbeContext,
  SessionMcpReadOnlyProbeUnavailableError,
} from "./agent-bundle-mcp-request-context.js";
import type { OAuthCredential } from "./auth-profiles/types.js";
import { resolveMcpBearerBundleConfig, withMcpAuthProfileBearer } from "./mcp-auth-profile.js";
import * as mcpHttpFetch from "./mcp-http-fetch.js";

const authMocks = vi.hoisted(() => ({
  resolveMcpOAuthAccessToken: vi.fn(),
}));

const profileMocks = vi.hoisted(() => {
  type Manager = ReturnType<typeof import("./auth-profiles/oauth-manager.js").createOAuthManager>;
  type Params = Parameters<Manager["resolveOAuthAccess"]>[0];
  type Result = Awaited<ReturnType<Manager["resolveOAuthAccess"]>>;
  return {
    credential: undefined as OAuthCredential | undefined,
    refreshCount: 0,
    resolveOAuthAccess:
      vi.fn<(params: Params, realResolve: (p: Params) => Promise<Result>) => Promise<Result>>(),
  };
});

vi.mock("./mcp-oauth.js", () => ({
  resolveMcpOAuthAccessToken: authMocks.resolveMcpOAuthAccessToken,
}));

vi.mock("./auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store-runtime.js")>()),
  loadAuthProfileStoreForRuntimeAsync: async () => ({
    version: 1,
    profiles: profileMocks.credential ? { "openai:default": profileMocks.credential } : {},
  }),
}));

vi.mock("./auth-profiles/oauth-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/oauth-manager.js")>();
  const realManager = actual.createOAuthManager();
  return {
    ...actual,
    createOAuthManager: () => ({
      resolveOAuthAccess: (
        params: Parameters<typeof realManager.resolveOAuthAccess>[0],
      ): ReturnType<typeof realManager.resolveOAuthAccess> =>
        profileMocks.resolveOAuthAccess(params, (next) => realManager.resolveOAuthAccess(next)),
    }),
  };
});

vi.mock("./auth-profiles/oauth-provider-operations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/oauth-provider-operations.js")>()),
  buildOAuthApiKey: async (credential: OAuthCredential) => credential.access,
}));

const envBearer = expect.stringMatching(/^Bearer \$\{OPENCLAW_MCP_AUTH_[A-F0-9]{12}_TOKEN}$/);
const url = "https://mcp.example.com/mcp";
const oauthServer = { url, type: "http", auth: "oauth" };

describe("mcp auth profile bearer projection", () => {
  beforeEach(() => {
    authMocks.resolveMcpOAuthAccessToken.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("projects existing MCP-native OAuth credentials without an auth profile", async () => {
    const buildMcpOAuthAuthorizationFetch = vi.spyOn(
      mcpHttpFetch,
      "buildMcpOAuthAuthorizationFetch",
    );
    authMocks.resolveMcpOAuthAccessToken.mockResolvedValueOnce("native-access-token");

    const resolved = await resolveMcpBearerBundleConfig({
      config: {
        mcpServers: {
          docs: {
            ...oauthServer,
            oauth: { scope: "docs.read" },
            requestTimeoutMs: 25,
          },
        },
      },
    });

    expect(resolved.config.mcpServers.docs).toMatchObject({
      url,
      headers: { Authorization: envBearer },
    });
    expect(resolved.config.mcpServers.docs?.auth).toBeUndefined();
    expect(resolved.config.mcpServers.docs?.oauth).toBeUndefined();
    expect(Object.values(resolved.env ?? {})).toEqual(["native-access-token"]);
    expectPartialCall(buildMcpOAuthAuthorizationFetch, {
      url,
      requestTimeoutMs: 25,
      headers: undefined,
    });
    expectPartialCall(authMocks.resolveMcpOAuthAccessToken, {
      identity: expect.objectContaining({
        serverName: "docs",
        serverUrl: url,
      }),
      config: { scope: "docs.read" },
      fetchFn: expect.any(Function),
    });
  });

  it("omits unavailable OAuth servers when graceful degradation is requested", async () => {
    authMocks.resolveMcpOAuthAccessToken.mockRejectedValueOnce(
      new Error('MCP server "gbrain" requires OAuth authorization.'),
    );
    const onServerUnavailable = vi.fn();

    const resolved = await resolveMcpBearerBundleConfig({
      config: {
        mcpServers: {
          gbrain: { ...oauthServer, url: "https://gbrain.example.com/mcp" },
          localTools: { command: "local-tools" },
        },
      },
      omitUnavailableOAuthServers: true,
      onServerUnavailable,
    });

    expect(resolved.config.mcpServers).toStrictEqual({
      localTools: { command: "local-tools" },
    });
    expect(onServerUnavailable).toHaveBeenCalledWith("gbrain", expect.any(Error));
  });

  describe("withMcpAuthProfileBearer read-only probe", () => {
    const profileId = "openai:default";
    const makeCredential = (access: string, expires: number): OAuthCredential => ({
      type: "oauth",
      provider: "openai",
      access,
      refresh: "refresh-token",
      expires,
    });
    const wrapBearer = (fetchFn: FetchLike) =>
      withMcpAuthProfileBearer({
        fetchFn,
        serverName: "docs",
        resourceUrl: url,
        authProfileId: profileId,
        cfg: {},
      });

    beforeEach(() => {
      profileMocks.credential = undefined;
      profileMocks.refreshCount = 0;
      profileMocks.resolveOAuthAccess
        .mockReset()
        .mockImplementation(async (params, realResolve) => {
          if (params.allowRefresh === false) {
            return realResolve(params);
          }
          profileMocks.refreshCount += 1;
          const refreshed = makeCredential(
            `refreshed-token-${profileMocks.refreshCount}`,
            Date.now() + 600_000,
          );
          profileMocks.credential = refreshed;
          return { apiKey: refreshed.access, credential: refreshed };
        });
    });

    it("injects an already usable profile token during a read-only probe without refreshing", async () => {
      profileMocks.credential = makeCredential("existing-access-token", Date.now() + 600_000);
      const fetchFn = vi.fn<FetchLike>(async () => new Response("ok", { status: 200 }));

      const response = await runInSessionMcpReadOnlyProbeContext(() =>
        wrapBearer(fetchFn)(url, { method: "POST" }),
      );

      expect(response.status).toBe(200);
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(new Headers(fetchFn.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
        "Bearer existing-access-token",
      );
      expect(profileMocks.refreshCount).toBe(0);
      expect(profileMocks.resolveOAuthAccess.mock.calls[0]?.[0].allowRefresh).toBe(false);
    });

    it.each([
      { label: "expired", offsetMs: -60_000 },
      { label: "inside refresh window", offsetMs: 60_000 },
    ])(
      "does not refresh or call HTTP during probe for $label token, then refreshes outside probe",
      async ({ offsetMs }) => {
        profileMocks.credential = makeCredential("stale-access-token", Date.now() + offsetMs);
        const fetchFn = vi.fn<FetchLike>(async () => new Response("ok", { status: 200 }));
        const wrapped = wrapBearer(fetchFn);

        await expect(
          runInSessionMcpReadOnlyProbeContext(() => wrapped(url, { method: "POST" })),
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof SessionMcpReadOnlyProbeUnavailableError &&
            isSessionMcpReadOnlyProbeUnavailableError(error),
        );
        expect(fetchFn).not.toHaveBeenCalled();
        expect(profileMocks.refreshCount).toBe(0);
        expect(profileMocks.resolveOAuthAccess.mock.calls[0]?.[0].allowRefresh).toBe(false);

        const response = await wrapped(url, { method: "POST" });
        expect(response.status).toBe(200);
        expect(profileMocks.refreshCount).toBe(1);
        expect(fetchFn).toHaveBeenCalledOnce();
        expect(new Headers(fetchFn.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
          "Bearer refreshed-token-1",
        );
        expect(profileMocks.resolveOAuthAccess.mock.calls.at(-1)?.[0].allowRefresh).toBeUndefined();
      },
    );

    it("throws probe unavailable instead of missing profile error without HTTP during probe", async () => {
      const fetchFn = vi.fn<FetchLike>(async () => new Response("ok", { status: 200 }));

      await expect(
        runInSessionMcpReadOnlyProbeContext(() => wrapBearer(fetchFn)(url, { method: "POST" })),
      ).rejects.toBeInstanceOf(SessionMcpReadOnlyProbeUnavailableError);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });
});
