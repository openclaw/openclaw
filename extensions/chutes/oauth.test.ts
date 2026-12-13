import { once } from "node:events";
import { createServer } from "node:net";
import type { OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import { waitForOAuthRedirect } from "openclaw/plugin-sdk/provider-auth-runtime";
import { jsonResponse, requestUrl } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginChutes, refreshChutesOAuthCredential as refreshChutes } from "./oauth.js";

const CHUTES_TOKEN_ENDPOINT = "https://api.chutes.ai/idp/token";
const CHUTES_USERINFO_ENDPOINT = "https://api.chutes.ai/idp/userinfo";
const REDIRECT_URI = "http://127.0.0.1:1456/oauth-callback";
const access = "at_123";
const refresh = "rt_123";
const realFetch = globalThis.fetch;
const waitForLocalOAuthCallbackMock = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  waitForLocalOAuthCallback: waitForLocalOAuthCallbackMock,
}));

function streamingResponse(body: string, status: number, keepOpen = false) {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
      },
      pull(controller) {
        if (!keepOpen) {
          controller.close();
        }
      },
      cancel,
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
  return { response, cancel };
}

function mockFetch(
  token = jsonResponse({ access_token: access, refresh_token: refresh, expires_in: 3600 }),
  userInfo = async (_init?: RequestInit) => new Response("not found", { status: 404 }),
) {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    if (url === CHUTES_TOKEN_ENDPOINT) {
      return token;
    }
    return url === CHUTES_USERINFO_ENDPOINT
      ? await userInfo(init)
      : new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchFn);
  return fetchFn;
}

async function rejectWhenAborted(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  if (!signal) {
    throw new Error("missing OAuth request signal");
  }
  signal.throwIfAborted();
  await once(signal, "abort");
  throw signal.reason;
}

function login(overrides: Partial<Parameters<typeof loginChutes>[0]> = {}) {
  let state = "";
  return loginChutes({
    app: { clientId: "cid_test", redirectUri: REDIRECT_URI, scopes: ["openid"] },
    onAuth: async ({ url }) => {
      state = new URL(url).searchParams.get("state") ?? "";
    },
    onPrompt: async () => `${REDIRECT_URI}?code=code_test&state=${state}`,
    ...overrides,
  });
}

const stored: OAuthCredential = {
  type: "oauth",
  provider: "chutes",
  access: "at_old",
  refresh: "rt_old",
  expires: 1_000_000,
  clientId: "cid_stored",
  email: "fred@example.com",
};

beforeEach(() => {
  waitForLocalOAuthCallbackMock.mockImplementation(async (params) => {
    const result = await waitForOAuthRedirect({
      server: {
        waitForCallback: () => Promise.withResolvers<never>().promise,
      },
      paste: params.paste,
      expectedState: params.expectedState,
    });
    if (result.type !== "authorization_code") {
      throw new Error("Expected authorization code");
    }
    return { code: result.code, state: result.state };
  });
});
afterEach(() => {
  waitForLocalOAuthCallbackMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/provider-auth-runtime");
  vi.resetModules();
});

it("uses an IPv6 loopback callback without changing the OAuth redirect URI", async () => {
  const redirectUri = "http://[::1]:1456/oauth-callback";
  waitForLocalOAuthCallbackMock.mockResolvedValue({ code: "code_test", state: "state_test" });
  const fetchFn = mockFetch();
  await expect(
    login({
      app: { clientId: "cid_test", redirectUri, scopes: ["openid"] },
      onPrompt: async () => {
        throw new Error("IPv6 callback must not require manual fallback");
      },
    }),
  ).resolves.toMatchObject({ access, refresh });
  expect(waitForLocalOAuthCallbackMock).toHaveBeenCalledWith(
    expect.objectContaining({ hostname: "::1", port: 1456, redirectUri }),
  );
  const tokenRequest = fetchFn.mock.calls[0]?.[1]?.body;
  expect((tokenRequest as URLSearchParams).get("redirect_uri")).toBe(redirectUri);
});

it("keeps listening after a browser refusal and exchanges the code that follows", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>(
    "openclaw/plugin-sdk/provider-auth-runtime",
  );
  waitForLocalOAuthCallbackMock.mockImplementation(actual.waitForLocalOAuthCallback);
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => {
    probe.close(() => resolve());
  });
  const redirectUri = `http://127.0.0.1:${port}/oauth-callback`;
  const fetchFn = mockFetch();
  const progress: string[] = [];
  let state = "";
  let browser: Promise<number[]> | undefined;
  const result = loginChutes({
    app: { clientId: "cid_test", redirectUri, scopes: ["openid"] },
    onAuth: async ({ url }) => {
      state = new URL(url).searchParams.get("state") ?? "";
    },
    onPrompt: async (_prompt, signal) => {
      const { promise, reject } = Promise.withResolvers<string>();
      signal?.addEventListener("abort", () => reject(new Error("prompt aborted")), { once: true });
      return promise;
    },
    onProgress: (message) => {
      progress.push(message);
      if (message.startsWith("Waiting for OAuth callback")) {
        browser = (async () => {
          const statuses = [];
          for (const query of [
            `error=access_denied&state=${state}`,
            `code=code_test&state=${state}`,
          ]) {
            const response = await realFetch(`${redirectUri}?${query}`);
            await response.text();
            statuses.push(response.status);
          }
          return statuses;
        })();
      }
    },
  });
  await expect(result).resolves.toMatchObject({ access, refresh });
  expect(await browser).toEqual([400, 200]);
  expect(progress).toContain(
    "Sign-in was not allowed. Go back to the sign-in page and allow access.",
  );
  const tokenRequest = fetchFn.mock.calls[0]?.[1]?.body as URLSearchParams;
  expect(tokenRequest.get("code")).toBe("code_test");
});

it("completes local sign-in from a pasted redirect without a loopback request", async () => {
  mockFetch();
  let state = "";
  const onPrompt = vi.fn<Parameters<typeof loginChutes>[0]["onPrompt"]>(
    async () => `${REDIRECT_URI}?code=code_test&state=${state}`,
  );
  const onAuth = vi.fn(async ({ url }: { url: string }) => {
    state = new URL(url).searchParams.get("state") ?? "";
  });
  await expect(login({ onAuth, onPrompt })).resolves.toMatchObject({ access, refresh });
  // The listener starts before the browser opens, so a fast browser return is not refused.
  expect(waitForLocalOAuthCallbackMock.mock.invocationCallOrder[0]).toBeLessThan(
    onAuth.mock.invocationCallOrder[0]!,
  );
  expect(onPrompt).toHaveBeenCalledOnce();
  expect(onPrompt.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
});

it("rejects a pasted redirect for a different sign-in before exchanging tokens", async () => {
  const fetchFn = mockFetch();
  await expect(
    login({ onPrompt: async () => `${REDIRECT_URI}?code=wrong&state=other` }),
  ).rejects.toThrow("different sign-in attempt");
  expect(fetchFn).not.toHaveBeenCalled();
});

it.each([
  ['{"access_token":"at","expires_in":1e309}', "invalid expires_in", "exchange"],
  ['{"expires_in":1800}', "no access_token", "refresh"],
])("rejects invalid token response: %s", async (body, message, phase) => {
  mockFetch(new Response(body, { headers: { "Content-Type": "application/json" } }));
  await expect(phase === "exchange" ? login() : refreshChutes(stored)).rejects.toThrow(
    `Chutes token ${phase} returned ${message}`,
  );
});

it("bounds and redacts token exchange error bodies", async () => {
  const leakedClientSecret = "oauth-client-secret-1234567890";
  const stream = streamingResponse(
    `${`client_secret=${leakedClientSecret}&reason=unavailable `.repeat(1024)}tail-marker`,
    502,
    true,
  );
  const fetchFn = mockFetch(stream.response);
  const error = await login().catch((caught: unknown) => caught);
  const message = (error as Error).message;
  expect(error).toMatchObject({ name: "ProviderHttpError", status: 502 });
  expect(message).not.toContain(leakedClientSecret);
  expect(message).not.toContain("tail-marker");
  expect((error as { errorBody?: string }).errorBody).not.toContain(leakedClientSecret);
  expect(stream.cancel).toHaveBeenCalledTimes(1);
  expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("keeps issued tokens when userinfo exceeds the fixed deadline", async () => {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
    expect(delay).toBe(30_000);
    return AbortSignal.abort(new DOMException("OAuth request timed out", "TimeoutError"));
  });
  mockFetch(undefined, rejectWhenAborted);
  expect(await login()).toMatchObject({ access, refresh, email: undefined, accountId: undefined });
});

it("cancels the userinfo error response body when profile lookup fails", async () => {
  const userInfoResponse = streamingResponse("temporarily unavailable", 503);
  mockFetch(undefined, async () => userInfoResponse.response);
  expect(await login()).toMatchObject({ access, email: undefined, accountId: undefined });
  expect(userInfoResponse.cancel).toHaveBeenCalledOnce();
});

it("cancels authentication when the caller aborts during userinfo", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled by caller");
  mockFetch(undefined, async (init) => {
    controller.abort(reason);
    return await rejectWhenAborted(init);
  });
  await expect(login({ signal: controller.signal })).rejects.toBe(reason);
});

it.each([
  { clientId: "cid_stored", next: "rt_new", secret: "secret_env" },
  { clientId: undefined, next: undefined, secret: "" },
])("refreshes $clientId / $next", async ({ clientId, next, secret }) => {
  vi.stubEnv("CHUTES_CLIENT_ID", "cid_env");
  vi.stubEnv("CHUTES_CLIENT_SECRET", secret);
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
  const fetchFn = mockFetch(
    jsonResponse({ access_token: "at_new", refresh_token: next, expires_in: 1800 }),
  );
  vi.spyOn(Date, "now").mockReturnValue(2_000_000);
  await expect(refreshChutes({ ...stored, clientId })).resolves.toEqual({
    ...stored,
    clientId: clientId ?? "cid_env",
    access: "at_new",
    refresh: next ?? "rt_old",
    expires: 3_500_000,
  });
  const request = fetchFn.mock.calls[0]?.[1];
  expect(request?.method).toBe("POST");
  const contentType = new Headers(request?.headers).get("content-type");
  expect(contentType).toBe("application/x-www-form-urlencoded");
  expect(Object.fromEntries(request?.body as URLSearchParams)).toEqual({
    grant_type: "refresh_token",
    client_id: clientId ?? "cid_env",
    refresh_token: "rt_old",
    ...(secret ? { client_secret: secret } : {}),
  });
  expect(timeoutSpy).toHaveBeenCalledExactlyOnceWith(30_000);
  expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it.each<[Partial<OAuthCredential>, string]>([
  [{ refresh: "" }, "This Chutes sign-in has no refresh token."],
  [{ clientId: undefined }, "This Chutes sign-in does not record its OAuth client id."],
])("rejects invalid refresh credentials: %j", async (overrides, message) => {
  vi.stubEnv("CHUTES_CLIENT_ID", "");
  await expect(refreshChutes({ ...stored, ...overrides })).rejects.toThrow(message);
});
