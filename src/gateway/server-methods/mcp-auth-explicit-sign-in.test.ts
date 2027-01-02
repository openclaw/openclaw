import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { operatorMcpOAuthIdentity } from "../../agents/mcp-oauth-identity.js";
import { applyMcpOAuthMutation } from "../../agents/mcp-oauth-store.mutations.js";
import type { McpOAuthMutation, McpOAuthStore } from "../../agents/mcp-oauth-store.types.js";
import { resolveMcpTransportConfig } from "../../agents/mcp-transport-config.js";
import { registerMcpOAuthCommands } from "../../cli/mcp-cli-oauth.js";
import type { OpenClawStateLeaseWorkerAuthority } from "../../state/openclaw-state-lease-worker-owner.js";
import type { WizardSession } from "../../wizard/session.js";
import { mcpAuthLoginHandlers } from "./mcp-auth-login.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  fetch: vi.fn(() => {
    throw new Error("Unexpected fetch in modeled sign-in");
  }),
  log: vi.fn(),
  runWithOwner: vi.fn(),
  startWizard: vi.fn(),
  store: vi.fn(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/client")>()),
  auth: mocks.auth,
}));
// mock-isolation: the modeled credential owner holds all state in process.
vi.mock("../../agents/mcp-oauth-store.js", () => ({
  readMcpOAuthStore: readStore,
  readMcpOAuthPendingAuthorization: (state: string) =>
    state === pendingState ? identity.storeKey : undefined,
  writeMcpOAuthPendingAuthorization: (_options: unknown, state: string) => {
    pendingState = state;
  },
  consumeOAuthState: (_options: unknown, state: string) => {
    if (pendingState !== state) {
      return false;
    }
    pendingState = undefined;
    return true;
  },
  mutateMcpOAuthStore: mocks.store,
  deleteMcpOAuthPendingAuthorization: () => {
    pendingState = undefined;
  },
}));
// mock-isolation: every mutation uses a synthetic lease with no database admission.
vi.mock("../../state/openclaw-state-lease.js", () => ({
  withOpenClawStateLeaseAsync: async (
    options: { key: string },
    _context: unknown,
    run: (ownedLease: typeof lease) => Promise<unknown>,
  ) => {
    expect(options.key).toBe(identity.storeKey);
    expect(leaseHeld).toBe(false);
    leaseHeld = true;
    try {
      return await run(lease);
    } finally {
      leaseHeld = false;
    }
  },
}));
vi.mock("../../state/openclaw-state-worker-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-state-worker-context.js")>()),
  captureOpenClawStateWorkerContext: () => ({ admission: { assertCurrent() {} } }),
}));
vi.mock("../../agents/mcp-http-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/mcp-http-fetch.js")>()),
  buildMcpOAuthAuthorizationFetch: () => mocks.fetch,
}));
vi.mock("../../plugins/mcp-auth-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/mcp-auth-status.js")>()),
  resolveOperatorMcpOAuthConnection: () => ({ config: resolved, server }),
}));
vi.mock("../../cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/local-state-owner.js")>()),
  runWithLocalStateOwner: mocks.runWithOwner,
}));
vi.mock("../../infra/oauth-loopback-callback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/oauth-loopback-callback.js")>()),
  startOAuthLoopbackCallbackServer: async () => ({ async close() {} }),
  waitForOAuthRedirect: async () => ({
    type: "success",
    code: modeledCode,
    parameters: new URLSearchParams(),
  }),
}));
vi.mock("../../logging/console.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/console.js")>()),
  writeRootConsoleLine: () => true,
}));
vi.mock("../../runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime.js")>();
  return { ...actual, defaultRuntime: { ...actual.defaultRuntime, log: mocks.log } };
});
// mock-isolation: invoke the wizard directly with a modeled consent collaborator.
vi.mock("./setup-admission.js", () => ({ startGatewayWizard: mocks.startWizard }));
// mock-isolation: consent is modeled with local values and no browser or server.
vi.mock("../provider-browser-auth.js", () => ({
  createProviderBrowserAuthSession: ({ signal }: { signal: AbortSignal }) => ({
    signal,
    assertCurrent: () => signal.throwIfAborted(),
    close() {},
    authorizePrepared: async ({
      prepare,
    }: {
      prepare: (url: string) => Promise<{ state?: string }>;
    }) => {
      const prepared = await prepare(redirectUrl);
      expect(prepared.state).toBe(pendingState);
      expect(prepared.state).toBeDefined();
      return { state: prepared.state, code: modeledCode };
    },
  }),
}));

const issuer = "https://identity.example.test";
const publicOrigin = "https://operator.example.test";
const redirectUrl = `${publicOrigin}/oauth/mcp/callback`;
const modeledCode = "modeled-consent";
const server = {
  url: "https://library.example.test/mcp",
  transport: "streamable-http",
  auth: "oauth",
  oauth: { strictScope: true, scope: "docs.read docs.search" },
} as const;
const cfg = { gateway: { publicOrigin }, mcp: { servers: { library: server } } };
const resolved = resolveMcpTransportConfig("library", server);
const identity = operatorMcpOAuthIdentity("library", server.url);
const priorGrant = {
  access_token: "modeled-prior-access",
  refresh_token: "modeled-prior-renewal",
  token_type: "Bearer",
  scope: "docs.read",
  issuer,
};
const replacementGrant = {
  access_token: "modeled-replacement-access",
  token_type: "Bearer",
  scope: "docs.read docs.search",
  issuer,
};
let store: McpOAuthStore;
let pendingState: string | undefined;
let leaseHeld = false;

function readStore(storeKey: string) {
  expect(storeKey).toBe(identity.storeKey);
  return structuredClone(store);
}

const lease = {
  signal: new AbortController().signal,
  assertCurrent: () => expect(leaseHeld).toBe(true),
  async assertOwned() {
    this.assertCurrent();
  },
};

async function invokeLogin(params: { sessionId?: string; callbackUrl?: string } = {}) {
  const respond = vi.fn();
  const request = {
    params: { serverName: "library", ...params },
    respond,
    context: { getRuntimeConfig: () => cfg, logGateway: { warn: vi.fn() } },
    client: { browserOrigin: publicOrigin, connect: { scopes: ["operator.admin"] } },
  } as GatewayRequestHandlerOptions;
  await mcpAuthLoginHandlers["mcp.authLogin"]!(request);
  return respond;
}

function runCli(...args: string[]) {
  const cmd = new Command();
  registerMcpOAuthCommands(cmd, {
    loadServer: async () => server,
    fail: (message) => {
      throw new Error(message);
    },
  });
  return cmd.parseAsync(args, { from: "user" });
}

beforeEach(() => {
  vi.clearAllMocks();
  store = { tokens: priorGrant, authorizationId: "prior-grant" };
  pendingState = undefined;
  mocks.store.mockImplementation(
    async (
      options: { storeKey: string; lease: unknown },
      mutation: McpOAuthMutation,
      authority?: OpenClawStateLeaseWorkerAuthority,
    ) => {
      expect(options).toMatchObject({ storeKey: identity.storeKey, lease });
      await lease.assertOwned();
      authority?.assertCurrent();
      authority?.beforeCommit?.();
      const result = applyMcpOAuthMutation(store, mutation);
      store = result.store;
      return result;
    },
  );
  mocks.auth.mockImplementation(
    async (
      provider: OAuthClientProvider,
      options: { authorizationCode?: string; forceReauthorization?: boolean; scope?: string },
    ) => {
      expect(store.tokens).toEqual(priorGrant);
      expect(store.authorizationId).toBe("prior-grant");
      expect(options.scope).toBe("docs.read docs.search");
      if (options.authorizationCode) {
        expect(options.authorizationCode).toBe(modeledCode);
        expect(await provider.codeVerifier()).toBe("modeled-verifier");
        await provider.saveTokens(replacementGrant);
        return "AUTHORIZED";
      }
      expect(await provider.tokens()).toEqual(priorGrant);
      expect(options.forceReauthorization).toBe(true);
      expect(provider.skipOfflineAccessConsentPrompt).toBe(true);
      const url = new URL("/authorize", issuer);
      url.searchParams.set("state", (await provider.state?.()) ?? "");
      await provider.saveCodeVerifier("modeled-verifier");
      await provider.redirectToAuthorization(url);
      expect(url.searchParams.get("scope")).toBe("docs.read docs.search");
      return "REDIRECT";
    },
  );
});

it.each(["Settings", "local CLI", "CLI with an owner"])(
  "requests the full allowed list and saves confirmed consent from %s",
  async (caller) => {
    if (caller === "Settings") {
      mocks.startWizard.mockImplementation(
        async ({
          createSession,
        }: {
          createSession: (assertCurrent: () => void) => WizardSession;
        }) => {
          const wizard = createSession(() => {});
          await wizard.whenSettled();
          expect(wizard.getStatus(), wizard.getError()).toBe("done");
        },
      );
      await invokeLogin({ sessionId: "modeled-attempt" });
      expect(mocks.startWizard).toHaveBeenCalledOnce();
    } else if (caller === "local CLI") {
      mocks.runWithOwner.mockImplementation(({ runLocal }) => runLocal(leaseOwner));
      await runCli("login", "library");
      expect(mocks.log).toHaveBeenCalledWith('MCP OAuth credentials saved for "library".');
    } else {
      mocks.runWithOwner.mockImplementation(({ onForeignOwner }) =>
        onForeignOwner({
          requestOwner: async (method: string, params: { callbackUrl?: string }) => {
            expect(method).toBe("mcp.authLogin");
            const respond = await invokeLogin(params);
            const [ok, result] = respond.mock.calls[0]!;
            expect(ok).toBe(true);
            return result;
          },
        }),
      );
      await runCli("login", "library");
      expect(store.tokens).toEqual(priorGrant);
      const callback = new URL(redirectUrl);
      callback.searchParams.set("state", pendingState ?? "");
      callback.searchParams.set("code", modeledCode);
      await runCli("login", "library", "--callback-url", callback.href);
      expect(mocks.log).toHaveBeenCalledWith('MCP OAuth credentials saved for "library".');
    }

    expect(store.tokens).toEqual(replacementGrant);
    expect(store.authorizationId).not.toBe("prior-grant");
    expect(store).not.toHaveProperty("codeVerifier");
    expect(pendingState).toBeUndefined();
    expect(mocks.auth).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).not.toHaveBeenCalled();
  },
);

const leaseOwner = { signal: lease.signal, assertCurrent() {} };
