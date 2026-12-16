import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer } from "node:net";
import type { OpenClawPluginApi, ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { ProviderAuthFailure, type OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerGooglePlanChatPaste } from "./plan-chat-paste.js";
import { googlePlanAuthMethod, refreshGooglePlanCredential } from "./plan-oauth.js";

const pluginState = vi.hoisted(() => ({ entries: new Map<string, unknown>(), fails: false }));
// mock-isolation: the real keyed store opens only on the host main thread, not in test workers.
vi.mock("openclaw/plugin-sdk/plugin-state-store-runtime", () => ({
  createPluginStateKeyedStore: (pluginId: string, { namespace }: { namespace: string }) => {
    const id = (key: string) => `${pluginId}/${namespace}/${key}`;
    const use = async <T>(run: () => T) => {
      if (pluginState.fails) {
        throw new Error("plugin state unavailable");
      }
      return run();
    };
    return {
      register: (key: string, value: unknown) =>
        use(() => void pluginState.entries.set(id(key), value)),
      lookup: (key: string) => use(() => pluginState.entries.get(id(key))),
      delete: (key: string) => use(() => pluginState.entries.delete(id(key))),
    };
  },
}));

const CLIENT_ID = "627614795142-8cahe9iqbo1i08bqtjap2dap8gtd1p2f.apps.googleusercontent.com";

type Sent = { body: URLSearchParams; dpop: string };
const formBody = (init: RequestInit) =>
  new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined);

function stubTokenEndpoint(responses: Response[]) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      sent.push({ body: formBody(init), dpop: headers.get("dpop") ?? "" });
      return responses.shift() ?? Response.json({ error: "unexpected" }, { status: 500 });
    }),
  );
  return sent;
}

function decodeProof(proof: string) {
  const [header, claims, signature] = proof.split(".");
  return {
    header: JSON.parse(Buffer.from(header ?? "", "base64url").toString()),
    claims: JSON.parse(Buffer.from(claims ?? "", "base64url").toString()),
    signed: Buffer.from(`${header}.${claims}`),
    signature: Buffer.from(signature ?? "", "base64url"),
  };
}

function boundCredential(nonce?: string): OAuthCredential {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    type: "oauth",
    provider: "google",
    access: "old-access",
    refresh: "refresh-token",
    expires: 1,
    accountId: "sub-1",
    dpop: {
      jwk: privateKey.export({ format: "jwk" }) as NonNullable<OAuthCredential["dpop"]>["jwk"],
      ...(nonce ? { nonce } : {}),
    },
  };
}

const useNonce = (nonce: string) =>
  Response.json({ error: "use_dpop_nonce" }, { status: 400, headers: { "DPoP-Nonce": nonce } });

describe("Google AI Ultra plan refresh", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retries once with Google's DPoP nonce and keeps the rotated nonce", async () => {
    const credential = boundCredential();
    const sent = stubTokenEndpoint([
      useNonce("nonce-1"),
      Response.json(
        { access_token: "new-access", expires_in: 3599, refresh_token_expires_in: 600_000 },
        { headers: { "DPoP-Nonce": "nonce-2" } },
      ),
    ]);

    const refreshed = await refreshGooglePlanCredential(credential);

    expect(sent).toHaveLength(2);
    const [first, second] = sent.map((request) => decodeProof(request.dpop));
    expect(first?.claims.nonce).toBeUndefined();
    expect(second?.claims.nonce).toBe("nonce-1");
    expect(second?.claims.jti).not.toBe(first?.claims.jti);
    // ES256 as raw R||S (64 bytes), verifiable with the public key in the proof header.
    expect(second?.signature).toHaveLength(64);
    expect(Object.keys(second?.header.jwk ?? {}).toSorted()).toEqual(["crv", "kty", "x", "y"]);
    expect(
      verify(
        "sha256",
        second!.signed,
        {
          key: createPublicKey({ key: second!.header.jwk, format: "jwk" }),
          dsaEncoding: "ieee-p1363",
        },
        second!.signature,
      ),
    ).toBe(true);
    expect(refreshed).toMatchObject({
      access: "new-access",
      refresh: "refresh-token",
      dpop: { jwk: credential.dpop?.jwk, nonce: "nonce-2" },
    });
    expect(refreshed.refreshExpiresAt).toBeGreaterThan(Date.now());
  });

  it("stops after one nonce retry", async () => {
    const sent = stubTokenEndpoint([useNonce("nonce-1"), useNonce("nonce-2"), useNonce("nonce-3")]);

    await expect(refreshGooglePlanCredential(boundCredential("stale"))).rejects.toMatchObject({
      oauthRefreshOutcome: { outcome: "unknown", status: 400 },
    });
    expect(sent).toHaveLength(2);
  });

  it("rejects a sign-in without a device key before calling Google", async () => {
    const sent = stubTokenEndpoint([]);
    const { dpop: _dpop, ...unbound } = boundCredential();

    await expect(refreshGooglePlanCredential(unbound)).rejects.toMatchObject({
      oauthRefreshOutcome: { outcome: "rejected", reason: "invalid_grant" },
    });
    expect(sent).toHaveLength(0);
  });
});

const SIGN_IN_NOTE =
  'Sign in with the Google account that has your Google AI Ultra plan, and keep "Use your Google Account to access generative AI capabilities" checked.';
const PASTE_PROMPT =
  "Approve sign-in in your browser. If the browser then shows a page that can't load, paste that page's address here";

describe("Sign in with Google (AI Ultra)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    pluginState.entries.clear();
  });

  it.each([false, true])(
    "finishes remote sign-in (chat: %s) and keys the profile by Google sub",
    async (chat) => {
      let authorizeUrl: URL | undefined;
      const notes: string[] = [];
      const prompts: string[] = [];
      const ctx = {
        config: {},
        isRemote: true,
        openUrl: async (url: string) => {
          if (!chat) {
            return;
          }
          authorizeUrl = new URL(url);
          const state = authorizeUrl.searchParams.get("state");
          const on = vi.fn();
          const api = { on } as unknown as OpenClawPluginApi;
          registerGooglePlanChatPaste(api);
          const dispatch = on.mock.calls.find(
            ([name]) => name === "before_dispatch",
          )![1] as Parameters<typeof api.on<"before_dispatch">>[1];
          await dispatch(
            {
              content: `http://127.0.0.1:8787/oauth2callback?code=auth-code&state=${state}`,
              sessionKey: "agent:main:telegram:direct:123",
              isGroup: false,
            },
            {},
          );
        },
        runtime: { log: () => {} },
        prompter: {
          note: async (message: string) => {
            notes.push(message);
          },
          progress: () => ({ update: () => {}, stop: () => {} }),
          text: async ({ message }: { message: string }) => {
            prompts.push(message);
            return `"${authorizeUrl?.searchParams.get("redirect_uri")}?code=auth-code&state=${authorizeUrl?.searchParams.get("state")}"`;
          },
        },
        existingProfiles: [],
        oauth: {
          ...(chat
            ? {
                authorize: async () => {
                  throw new Error("Chat sign-in cannot use the Gateway browser callback");
                },
              }
            : {}),
          createVpsAwareHandlers: (params: { openUrl: (url: string) => Promise<unknown> }) => ({
            onAuth: async ({ url }: { url: string }) => {
              authorizeUrl = new URL(url);
              await params.openUrl(url);
            },
            onPrompt: async () =>
              `"${authorizeUrl?.searchParams.get("redirect_uri")}?code=auth-code&state=${authorizeUrl?.searchParams.get("state")}"`,
          }),
        },
      } as unknown as ProviderAuthContext;
      const idToken = (claims: Record<string, unknown>) =>
        `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
      const sent: Sent[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          sent.push({
            body: formBody(init),
            dpop: new Headers(init.headers).get("dpop") ?? "",
          });
          return Response.json({
            access_token: "access",
            expires_in: 3599,
            refresh_token: "refresh",
            refresh_token_expires_in: 604_800,
            scope: "openid https://www.googleapis.com/auth/generative-language.peruserquota",
            id_token: idToken({
              iss: "https://accounts.google.com",
              aud: CLIENT_ID,
              sub: "1076915035",
              email: "user@example.com",
              nonce: authorizeUrl?.searchParams.get("nonce"),
              exp: Math.floor(Date.now() / 1000) + 3600,
            }),
          });
        }),
      );

      const result = await googlePlanAuthMethod.run(ctx);

      // Before sign-in: one line. The paste step explains the page that can't load, and only a
      // terminal on another host offers the SSH tunnel.
      const note = notes.join("\n");
      expect(note).not.toContain("Access blocked");
      expect(note).not.toContain("ssh -L");
      if (chat) {
        expect(note).toContain(
          "Send that page's full address (it starts with http://127.0.0.1:8787) here.",
        );
        expect(prompts).toEqual([]);
      } else {
        expect(note).toBe(SIGN_IN_NOTE);
        expect(prompts).toEqual([
          expect.stringMatching(
            /page that can't load, paste that page's address here\nOr, before you approve, run ssh -L (\d+):127\.0\.0\.1:\1 <this host> on the browser's computer\.$/,
          ),
        ]);
      }
      expect(authorizeUrl?.searchParams.get("scope")).toContain("generative-language.peruserquota");
      expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
      const exchange = decodeProof(sent[0]?.dpop ?? "");
      expect(exchange.claims.jti).toBe(
        createHash("sha256").update("auth-code").digest("base64url"),
      );
      expect(exchange.claims.nonce).toBeUndefined();
      expect(result.profiles).toEqual([
        {
          profileId: "google:1076915035",
          credential: expect.objectContaining({
            type: "oauth",
            provider: "google",
            email: "user@example.com",
            accountId: "1076915035",
            subscriptionType: "google-ai-ultra",
            refresh: "refresh",
            dpop: {
              jwk: expect.objectContaining({ kty: "EC", crv: "P-256", d: expect.any(String) }),
            },
            refreshExpiresAt: expect.any(Number),
          }),
        },
      ]);
    },
  );

  function signInContext(
    onPrompt: (authorizeUrl: URL, signal?: AbortSignal) => Promise<string>,
    isRemote = true,
  ) {
    let authorizeUrl: URL | undefined;
    return {
      config: {},
      isRemote,
      openUrl: async () => {},
      runtime: { log: () => {} },
      prompter: {
        note: async () => {},
        progress: () => ({ update: () => {}, stop: () => {} }),
        // Like the real prompt: an address its validator refuses never returns.
        text: async (params: {
          validate?: (value: string) => string | undefined;
          signal?: AbortSignal;
        }) => {
          const value = await onPrompt(authorizeUrl!, params.signal);
          const problem = params.validate?.(value);
          if (problem) {
            throw new Error(`The prompt stays open: ${problem}`);
          }
          return value;
        },
      },
      existingProfiles: [],
      oauth: {
        createVpsAwareHandlers: () => ({
          onAuth: async ({ url }: { url: string }) => {
            authorizeUrl = new URL(url);
          },
          onPrompt: (_prompt: unknown, signal?: AbortSignal) => onPrompt(authorizeUrl!, signal),
        }),
      },
    } as unknown as ProviderAuthContext;
  }

  function stubPlanToken(nonce: () => string | null, refreshResponses?: Response[]) {
    const codes: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        codes.push(formBody(init).get("code"));
        if (formBody(init).get("grant_type") === "refresh_token" && refreshResponses) {
          return (
            refreshResponses.shift() ?? Response.json({ error: "unexpected" }, { status: 500 })
          );
        }
        return Response.json({
          access_token: "access",
          expires_in: 3599,
          refresh_token: "refresh",
          refresh_token_expires_in: 604_800,
          scope: "openid https://www.googleapis.com/auth/generative-language.peruserquota",
          id_token: `e30.${Buffer.from(
            JSON.stringify({
              iss: "https://accounts.google.com",
              aud: CLIENT_ID,
              sub: "1076915035",
              email: "user@example.com",
              nonce: nonce(),
              exp: Math.floor(Date.now() / 1000) + 3600,
            }),
          ).toString("base64url")}.sig`,
        });
      }),
    );
    return codes;
  }

  it.each(["paste", "listener"] as const)(
    "finishes local sign-in via %s with the paste prompt open",
    async (winner) => {
      const callback = Promise.withResolvers<{
        type: "authorization_code";
        code: string;
        state: string;
        parameters: URLSearchParams;
      }>();
      const close = vi.fn(async () => {});
      const waitForCallback = vi.fn(() => callback.promise);
      vi.spyOn(providerAuthRuntime, "startProviderOAuthLoopbackCallbackServer").mockResolvedValue({
        redirectUrl: "http://127.0.0.1:8787/oauth2callback",
        waitForCallback,
        close,
        complete: async () => {},
      });
      let nonce: string | null = null;
      let pasteSignal: AbortSignal | undefined;
      const codes = stubPlanToken(() => nonce);
      const prompt = vi.fn(async (url: URL, signal?: AbortSignal) => {
        nonce = url.searchParams.get("nonce");
        pasteSignal = signal;
        const state = url.searchParams.get("state")!;
        if (winner === "listener") {
          callback.resolve({
            type: "authorization_code",
            code: "auth-code",
            state,
            parameters: new URLSearchParams({ code: "auth-code", state }),
          });
          return await new Promise<string>(() => {});
        }
        return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${state}`;
      });
      const ctx = signInContext(prompt, false);
      const note = vi.spyOn(ctx.prompter, "note");
      const text = vi.spyOn(ctx.prompter, "text");

      const result = await googlePlanAuthMethod.run(ctx);

      expect(prompt).toHaveBeenCalledOnce();
      expect(waitForCallback).toHaveBeenCalledOnce();
      expect(pasteSignal?.aborted).toBe(true);
      expect(close).toHaveBeenCalled();
      expect(codes).toEqual(["auth-code", null]);
      expect(result.profiles[0]?.profileId).toBe("google:1076915035");
      expect(note.mock.calls.map(([message]) => message)).toEqual([SIGN_IN_NOTE]);
      expect(text.mock.calls[0]?.[0].message).toBe(PASTE_PROMPT);
    },
  );

  it("ends a remote sign-in and frees its port when the paste prompt is cancelled", async () => {
    const cancelled = new WizardCancelledError();
    const ctx = signInContext(async () => {
      throw cancelled;
    });

    // Before the fix the sign-in waited for the loopback listener's 10-minute timeout.
    await expect(googlePlanAuthMethod.run(ctx)).rejects.toBe(cancelled);
    const server = createServer();
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject).listen(8787, "127.0.0.1", listening.resolve);
    await listening.promise;
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  });

  it("keeps the SSH tunnel out of a Gateway-hosted sign-in step", async () => {
    let nonce: string | null = null;
    stubPlanToken(() => nonce);
    const ctx = signInContext(async (url) => {
      nonce = url.searchParams.get("nonce");
      return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${url.searchParams.get("state")}`;
    });
    // Control UI and the phone apps run the sign-in as Gateway steps, which can open links.
    ctx.prompter.openUrl = async () => {};
    const note = vi.spyOn(ctx.prompter, "note");
    const text = vi.spyOn(ctx.prompter, "text");

    await googlePlanAuthMethod.run(ctx);

    expect(note.mock.calls.map(([message]) => message)).toEqual([SIGN_IN_NOTE]);
    expect(text.mock.calls[0]?.[0].message).toBe(PASTE_PROMPT);
  });

  it("names Google's Access blocked page when the browser sign-in times out", async () => {
    const ctx = signInContext(async () => await new Promise<string>(() => {}));
    // Control UI on a loopback address: Google returns to the Gateway, or never does.
    ctx.prompter.openUrl = async () => {};
    ctx.oauth.authorize = async ({ buildAuthorizationUrl }) => {
      buildAuthorizationUrl("http://127.0.0.1:18789/auth/callback");
      throw new ProviderAuthFailure("timed_out");
    };

    await expect(googlePlanAuthMethod.run(ctx)).rejects.toMatchObject({
      reason: "timed_out",
      recovery: "restart",
      message:
        'Sign-in timed out. If Google showed an "Access blocked" page, this Google account is not enabled for the Google AI Ultra plan sign-in yet: choose "Gemini API key" instead.',
    });
  });

  // Sign-ins in a row against one token endpoint; the first returns `shortGrant`, later ones a full grant.
  function planSignIns(shortGrant: Record<string, unknown>) {
    pluginState.entries.clear();
    const urls: URL[] = [];
    let sent = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          access_token: "access",
          expires_in: 3599,
          refresh_token: "refresh",
          scope: "openid email https://www.googleapis.com/auth/generative-language.peruserquota",
          id_token: `e30.${Buffer.from(
            JSON.stringify({
              iss: "https://accounts.google.com",
              aud: CLIENT_ID,
              sub: "1076915035",
              email: "user@example.com",
              nonce: urls.at(-1)?.searchParams.get("nonce"),
              exp: Math.floor(Date.now() / 1000) + 3600,
            }),
          ).toString("base64url")}.sig`,
          ...(sent++ === 0 ? shortGrant : {}),
        }),
      ),
    );
    const signIn = () =>
      googlePlanAuthMethod.run(
        signInContext(async (url) => {
          urls.push(url);
          return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${url.searchParams.get("state")}`;
        }),
      );
    return { urls, signIn };
  }

  it.each([
    ["without the Gemini permission", { scope: "openid email" }],
    ["without a refresh token", { refresh_token: undefined }],
  ])(
    "asks for consent on the next sign-in only after one comes back %s",
    async (_case, shortGrant) => {
      const { urls, signIn } = planSignIns(shortGrant);

      await expect(signIn()).rejects.toThrow();
      expect(JSON.stringify([...pluginState.entries])).not.toContain("user@example.com");
      await signIn();
      await signIn();

      expect(urls.map((url) => url.searchParams.get("prompt"))).toEqual([null, "consent", null]);
      expect(urls.some((url) => url.searchParams.has("login_hint"))).toBe(false);
    },
  );

  function signInWithRefresh(responses: Response[]) {
    let nonce: string | null = null;
    stubPlanToken(() => nonce, responses);
    return signInContext(async (url) => {
      nonce = url.searchParams.get("nonce");
      return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${url.searchParams.get("state")}`;
    });
  }

  it.each([undefined, 86_400])(
    "validates a fresh grant with the same device key and persists refreshed metadata (lifetime: %s)",
    async (refreshLifetime) => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      const ctx = signInWithRefresh([
        useNonce("first-refresh-nonce"),
        Response.json(
          {
            access_token: "validated-access",
            expires_in: 1800,
            refresh_token: "rotated-refresh",
            refresh_token_expires_in: refreshLifetime,
          },
          { headers: { "DPoP-Nonce": "rotated-nonce" } },
        ),
      ]);
      const result = await googlePlanAuthMethod.run(ctx);
      const credential = result.profiles[0]?.credential;
      const requests = vi.mocked(fetch).mock.calls.map(([, init]) => ({
        body: formBody(init!),
        proof: decodeProof(new Headers(init!.headers).get("dpop")!),
      }));
      expect(requests.map(({ body }) => body.get("grant_type"))).toEqual([
        "authorization_code",
        "refresh_token",
        "refresh_token",
      ]);
      expect(requests[1]?.proof.header.jwk).toEqual(requests[0]?.proof.header.jwk);
      expect(requests[2]?.proof.header.jwk).toEqual(requests[0]?.proof.header.jwk);
      expect(requests[1]?.proof.claims.nonce).toBeUndefined();
      expect(requests[2]?.proof.claims.nonce).toBe("first-refresh-nonce");
      expect(credential).toMatchObject({
        access: "validated-access",
        refresh: "rotated-refresh",
        expires: now + 1_800_000,
        refreshExpiresAt: now + (refreshLifetime ?? 604_800) * 1000,
        dpop: { nonce: "rotated-nonce" },
      });
    },
  );

  it("fails fresh sign-in when Google rejects the device proof after its clock retry", async () => {
    const ctx = signInWithRefresh([
      Response.json(
        { error: "invalid_dpop_proof" },
        { status: 400, headers: { Date: new Date(Date.now() + 60_000).toUTCString() } },
      ),
      Response.json({ error: "invalid_dpop_proof" }, { status: 400 }),
    ]);

    await expect(googlePlanAuthMethod.run(ctx)).rejects.toMatchObject({
      name: "ProviderAuthFailure",
      reason: "grant_rejected",
      message: expect.stringContaining("Sync this device’s clock"),
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "explains that sign-in cannot repair disabled client access (fresh: %s)",
    async (fresh) => {
      const refusal = Response.json(
        {
          error: {
            code: 403,
            message: "OAuth client is not authorized",
            details: [{ reason: "SERVICE_DISABLED" }],
          },
        },
        { status: 403 },
      );
      let result: Promise<unknown>;
      if (fresh) {
        result = googlePlanAuthMethod.run(signInWithRefresh([refusal]));
      } else {
        stubTokenEndpoint([refusal]);
        result = refreshGooglePlanCredential(boundCredential());
      }
      await expect(result).rejects.toMatchObject({
        ...(fresh
          ? { name: "ProviderAuthFailure", reason: "client_misconfigured" }
          : { oauthRefreshOutcome: { outcome: "rejected", reason: "unauthorized_client" } }),
        message: expect.stringContaining("Signing in again won’t help"),
      });
      expect(pluginState.entries.size).toBe(0);
    },
  );

  it("forces consent after fresh sign-in validation loses the Gemini permission", async () => {
    const ctx = signInWithRefresh([
      Response.json({ access_token: "short-scope", expires_in: 3600, scope: "openid email" }),
    ]);
    await expect(googlePlanAuthMethod.run(ctx)).rejects.toMatchObject({
      name: "ProviderAuthFailure",
      reason: "scope_missing",
    });
    let nextUrl: URL | undefined;
    stubPlanToken(() => nextUrl?.searchParams.get("nonce") ?? null);
    await googlePlanAuthMethod.run(
      signInContext(async (url) => {
        nextUrl = url;
        return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${url.searchParams.get("state")}`;
      }),
    );
    expect(nextUrl?.searchParams.get("prompt")).toBe("consent");
  });

  it.each(["short scope", "scope refusal"] as const)(
    "forces consent after runtime refresh returns %s and retains structured failure",
    async (failure) => {
      stubTokenEndpoint([
        failure === "short scope"
          ? Response.json({ access_token: "short-scope", expires_in: 3600, scope: "openid email" })
          : Response.json(
              {
                error: {
                  code: 403,
                  message: "Request had insufficient authentication scopes.",
                  status: "PERMISSION_DENIED",
                  details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
                },
              },
              { status: 403 },
            ),
      ]);
      await expect(refreshGooglePlanCredential(boundCredential())).rejects.toMatchObject({
        oauthRefreshOutcome: { outcome: "rejected", reason: "invalid_scope" },
      });
      let nextUrl: URL | undefined;
      stubPlanToken(() => nextUrl?.searchParams.get("nonce") ?? null);
      await googlePlanAuthMethod.run(
        signInContext(async (url) => {
          nextUrl = url;
          return `${url.searchParams.get("redirect_uri")}?code=auth-code&state=${url.searchParams.get("state")}`;
        }),
      );
      expect(nextUrl?.searchParams.get("prompt")).toBe("consent");
    },
  );

  it("signs in as before when the plugin state cannot be read or written", async () => {
    const { urls, signIn } = planSignIns({ scope: "openid email" });
    pluginState.fails = true;
    try {
      await expect(signIn()).rejects.toMatchObject({ reason: "scope_missing" });
      await expect(signIn()).resolves.toMatchObject({
        profiles: [{ profileId: "google:1076915035" }],
      });
    } finally {
      pluginState.fails = false;
    }

    expect(urls.map((url) => url.searchParams.get("prompt"))).toEqual([null, null]);
  });

  const accessBlocked =
    'If Google shows an "Access blocked" page for this app, this Google account is not enabled for the Google AI Ultra plan sign-in yet: close that page and choose "Gemini API key" instead.';

  it("ends the sign-in with the Access blocked sentence when Google's error page is pasted", async () => {
    const prompt = vi.fn(
      async () =>
        "https://accounts.google.com/signin/oauth/error/v2?authError=ChVhY2Nlc3NfZGVuaWVk&client_id=x",
    );

    await expect(googlePlanAuthMethod.run(signInContext(prompt))).rejects.toMatchObject({
      reason: "grant_rejected",
      recovery: "restart",
      message: accessBlocked,
    });
    expect(prompt).toHaveBeenCalledOnce();
  });
});

describe("signing in again to a Google AI Ultra plan account", () => {
  const planCredential = (
    accountId: string,
    displayName?: string,
  ): OAuthCredential & {
    type: "oauth";
    provider: string;
  } => ({
    type: "oauth",
    provider: "google",
    access: "access",
    refresh: "refresh",
    expires: 2_100_000_000_000,
    accountId,
    ...(displayName ? { displayName } : {}),
  });

  it("recognizes the same Google account so its saved name is kept", () => {
    const matches = googlePlanAuthMethod.matchesSharedAccount;
    expect(matches?.(planCredential("1076915035"), planCredential("1076915035", "Work"))).toBe(
      true,
    );
    expect(matches?.(planCredential("1076915035"), planCredential("2000000000", "Work"))).toBe(
      false,
    );
  });
});
