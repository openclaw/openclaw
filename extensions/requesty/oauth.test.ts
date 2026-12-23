import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import * as ssrf from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRequestyOAuthAuthMethod } from "./oauth.js";

const API = "https://api-v2.requesty.ai";
const GROUPS = [
  { id: "group-1", name: "Default" },
  { id: "group-2", name: "Research" },
];
const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const release = vi.fn(async () => undefined);
const login = (ctx: ProviderAuthContext) => createRequestyOAuthAuthMethod().run(ctx);

function respondWith(groups: unknown[], token: unknown = { access_token: "access-1" }) {
  fetchImpl.mockImplementation(async (url) => {
    if (url === `${API}/v1/oauth/token`) {
      return Response.json({ token_type: "Bearer", expires_in: 600, ...(token as object) });
    }
    if (url === `${API}/v1/manage/group`) {
      return Response.json({ groups });
    }
    return Response.json({ api_key_id: "key-1", api_key: "fixture-key" });
  });
}

function request(path: string) {
  const call = fetchImpl.mock.calls.find(([url]) => url === `${API}${path}`);
  assert(call, `Expected a request to ${path}`);
  const init = call[1];
  assert(init && typeof init.body !== "object");
  return { headers: new Headers(init.headers), body: init.body, method: init.method };
}

function context(answer: (signInUrl: URL) => Promise<string | void>) {
  const progress = { update: vi.fn(), stop: vi.fn() };
  const opened = Promise.withResolvers<URL>();
  const openUrl = vi.fn(async (url: string) => {
    opened.resolve(new URL(url));
    const pasted = await answer(new URL(url));
    if (pasted) {
      paste.resolve(pasted);
    }
  });
  const paste = Promise.withResolvers<string>();
  const validations: Array<(value: string) => string | undefined> = [];
  const text = vi.fn<ProviderAuthContext["prompter"]["text"]>(async ({ validate, signal }) => {
    assert(validate);
    validations.push(validate);
    signal?.addEventListener("abort", () => paste.reject(signal.reason), { once: true });
    return await paste.promise;
  });
  const select = vi.fn(async () => "group-2");
  const ctx = {
    config: {},
    isRemote: false,
    openUrl,
    prompter: { text, select, progress: () => progress },
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    oauth: { createVpsAwareHandlers: vi.fn() },
  } as unknown as ProviderAuthContext;
  return { ctx, progress, select, text, validations, opened: opened.promise };
}

async function returnToLoopback(signInUrl: URL, query?: string) {
  const redirect = new URL(signInUrl.searchParams.get("redirect_uri") ?? "");
  redirect.search = query ?? `code=AUTHCODE&state=${signInUrl.searchParams.get("state")}`;
  await fetch(redirect);
}

beforeEach(() => {
  fetchImpl.mockReset();
  respondWith([GROUPS[0]]);
  vi.spyOn(ssrf, "fetchWithSsrFGuard").mockImplementation(async ({ url, init, beforeRequest }) => {
    beforeRequest?.();
    return { response: await fetchImpl(url, init), finalUrl: url, release };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  release.mockClear();
});

it("signs in on an ephemeral loopback port and saves a key for the only group", async () => {
  const { ctx, select, opened } = context((url) => returnToLoopback(url));
  const result = await login(ctx);
  const signInUrl = await opened;
  const redirectUri = signInUrl.searchParams.get("redirect_uri");

  expect(signInUrl.origin + signInUrl.pathname).toBe(`${API}/v1/oauth/authorize`);
  expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/callback$/);
  expect(Object.fromEntries(signInUrl.searchParams)).toMatchObject({
    response_type: "code",
    client_id: "requesty-openclaw",
    scope: "manage:group:r manage:apikey:w",
    resource: `${API}/v1/manage`,
    code_challenge_method: "S256",
  });

  const token = request("/v1/oauth/token");
  assert(typeof token.body === "string");
  const form = new URLSearchParams(token.body);
  expect(token.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  expect(Object.fromEntries(form)).toEqual({
    grant_type: "authorization_code",
    code: "AUTHCODE",
    redirect_uri: redirectUri,
    client_id: "requesty-openclaw",
    code_verifier: expect.any(String),
  });
  expect(signInUrl.searchParams.get("code_challenge")).toBe(
    createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url"),
  );

  expect(request("/v1/manage/group").headers.get("authorization")).toBe("Bearer access-1");
  const created = request("/v1/manage/apikey");
  assert(typeof created.body === "string");
  expect(created.headers.get("authorization")).toBe("Bearer access-1");
  expect(JSON.parse(created.body)).toEqual({
    name: expect.stringMatching(/^OpenClaw( \([0-9A-Za-z_-]{1,40}\))?$/),
    group_id: "group-1",
  });
  expect(select).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    profiles: [
      {
        profileId: "requesty:default",
        credential: {
          type: "api_key",
          provider: "requesty",
          key: "fixture-key",
          displayName: "Requesty OAuth",
          metadata: { authFlow: "oauth-pkce" },
        },
      },
    ],
    defaultModel: "requesty/requesty-free",
  });
  expect(release).toHaveBeenCalledTimes(3);
});

it("saves only the credential when signing in from Models and leaves provider config alone", async () => {
  const onboarding = context((url) => returnToLoopback(url));
  expect((await login(onboarding.ctx)).configPatch?.models?.providers).toHaveProperty("requesty");

  const models = context((url) => returnToLoopback(url));
  const result = await login({ ...models.ctx, credentialOnly: true });
  expect(result.configPatch).toBeUndefined();
  expect(result.profiles).toMatchObject([{ profileId: "requesty:default" }]);
});

it("asks which group owns the key when the account has several", async () => {
  respondWith(GROUPS);
  const { ctx, select } = context((url) => returnToLoopback(url));
  await login(ctx);
  expect(select).toHaveBeenCalledWith({
    message: "Choose the Requesty group for this API key",
    options: [
      { value: "group-1", label: "Default" },
      { value: "group-2", label: "Research" },
    ],
  });
  const body = request("/v1/manage/apikey").body;
  assert(typeof body === "string");
  expect(JSON.parse(body)).toMatchObject({ group_id: "group-2" });
});

it("creates no key when the group answer is not one of the listed groups", async () => {
  respondWith(GROUPS);
  const { ctx, select } = context((url) => returnToLoopback(url));
  select.mockResolvedValueOnce("group-unlisted");
  await expect(login(ctx)).rejects.toMatchObject({
    message: expect.stringContaining(
      "the chosen group is not one of your Requesty groups. No API key was created.",
    ),
    reason: "grant_rejected",
    recovery: "restart",
  });
  expect(fetchImpl.mock.calls.map(([url]) => url)).not.toContain(`${API}/v1/manage/apikey`);
});

it("stops with the API key path when the account has no group yet", async () => {
  respondWith([]);
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({
    message: expect.stringContaining(
      "not in a group that can own an API key yet. Sign in again in a moment, or create a key at https://app.requesty.ai/api-keys and choose Requesty API key.",
    ),
    reason: "provider_unavailable",
    recovery: "wait",
  });
  expect(fetchImpl.mock.calls.map(([url]) => url)).not.toContain(`${API}/v1/manage/apikey`);
});

it("finishes from a pasted redirect when the browser cannot reach the listener", async () => {
  const { ctx, validations } = context(async (url) => {
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
    redirect.search = `code=PASTED&state=${url.searchParams.get("state")}`;
    return redirect.toString();
  });
  await expect(login(ctx)).resolves.toMatchObject({
    profiles: [{ credential: { key: "fixture-key" } }],
  });
  const body = request("/v1/oauth/token").body;
  assert(typeof body === "string");
  expect(new URLSearchParams(body).get("code")).toBe("PASTED");
  const [validate] = validations;
  assert(validate);
  expect(validate("http://127.0.0.1:1/callback?code=PASTED&state=other")).toEqual(
    expect.any(String),
  );
});

it("keeps waiting after a refused consent and finishes once access is allowed", async () => {
  const { ctx, progress } = context(async (url) => {
    await returnToLoopback(url, `error=access_denied&state=${url.searchParams.get("state")}`);
    await returnToLoopback(url);
  });
  await expect(login(ctx)).resolves.toMatchObject({ defaultModel: "requesty/requesty-free" });
  expect(progress.update).toHaveBeenCalledWith(expect.any(String), "consent_denied");
});

it("reports a rejected token exchange without creating a key", async () => {
  fetchImpl.mockImplementation(async () =>
    Response.json(
      { error: "invalid_grant", error_description: "invalid authorization code" },
      { status: 400 },
    ),
  );
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({
    message: expect.stringContaining("Requesty OAuth token exchange failed (400)"),
    reason: "grant_rejected",
    recovery: "restart",
  });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it("rejects a token that is not a Bearer token", async () => {
  respondWith([GROUPS[0]], { access_token: "access-1", token_type: "mac" });
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({
    message: expect.stringContaining("returned no usable access token"),
    reason: "provider_unavailable",
    recovery: "wait",
  });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("offers wait guidance when Requesty rate limits group lookup", async () => {
  fetchImpl
    .mockResolvedValueOnce(Response.json({ access_token: "access-1", token_type: "Bearer" }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({ reason: "rate_limited", recovery: "wait" });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("offers a restart when the token endpoint is unreachable", async () => {
  fetchImpl.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({ reason: "network", recovery: "restart" });
});

it("offers wait guidance when Requesty returns malformed JSON", async () => {
  fetchImpl.mockResolvedValueOnce(new Response("not JSON"));
  const { ctx } = context((url) => returnToLoopback(url));
  await expect(login(ctx)).rejects.toMatchObject({
    reason: "provider_unavailable",
    recovery: "wait",
  });
  expect(release).toHaveBeenCalledOnce();
});
