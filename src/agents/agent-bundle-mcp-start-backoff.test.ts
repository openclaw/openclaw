import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  acquireSessionMcpRuntime,
  disposeAllSessionMcpRuntimes,
  reloadSessionMcpRuntimes,
} from "./agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { readMcpCatalogFailureCode } from "./agent-bundle-mcp-runtime-shared.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import type { SessionMcpRequesterScope, SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { buildMcpDiagnosticPromptFragments } from "./embedded-agent-runner/run/mcp-diagnostic-prompt.js";
import { projectRuntimeContextFragments } from "./internal-runtime-context.js";
import { OpenClawStreamableHTTPClientTransport } from "./mcp-http-transport.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity, requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import {
  saveMcpOAuthAccessTokenForTest,
  seedMcpOAuthStoreForTest,
  withMcpOAuthProviderForTest,
} from "./mcp-oauth.test-support.js";
import {
  createMcpStartupBackoff,
  recordMcpInitializeRetryDeadline,
  resetMcpStartupBackoff,
} from "./mcp-startup-backoff.js";
import * as mcpTransport from "./mcp-transport.js";
import { acquireNativeMcpServer } from "./native-mcp-runtime.js";

const { warn } = vi.hoisted(() => ({
  warn: vi.fn(),
}));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: warn,
}));
vi.mock("./embedded-agent-mcp.js", () => ({
  loadEmbeddedAgentMcpConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
    mcpServers: cfg.mcp?.servers ?? {},
    diagnostics: [],
  }),
}));

const runtimes: SessionMcpRuntime[] = [];
const transports: OpenClawStreamableHTTPClientTransport[] = [];
let initializes = 0;
let remoteToolName = "probe";
let reachable = false;
let invalidListing = false;
let initializeLimit: string | undefined;
let initializeLimitAt = 3;
let listRateLimit: string | null | undefined;
let listRequests = 0;
let listToolsGate: Promise<string | void> | undefined;
let oauthRequired = false;
let oauthRequesterScope: SessionMcpRequesterScope | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  transports.length = 0;
  initializes = 0;
  remoteToolName = "probe";
  reachable = false;
  invalidListing = false;
  initializeLimit = undefined;
  initializeLimitAt = 3;
  listRateLimit = undefined;
  listRequests = 0;
  listToolsGate = undefined;
  oauthRequired = false;
  oauthRequesterScope = undefined;
  warn.mockClear();
  vi.spyOn(mcpTransport, "resolveMcpTransport").mockImplementation((serverName: string) => {
    const fetchFixture = async (_input: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      if (oauthRequired && !new Headers(init.headers).has("authorization")) {
        initializes += 1;
        return new Response(null, { status: 401 });
      }
      const message = JSON.parse(await new Response(init.body).text()) as {
        id?: number;
        method: string;
      };
      if (message.method === "server/discover") {
        const error = { code: -32601, message: "Method not found" };
        return Response.json({ jsonrpc: "2.0", id: message.id, error });
      }
      if (message.method === "initialize") {
        initializes += 1;
        if (initializeLimit && serverName === "remote") {
          return new Response("private upstream response", {
            status: 429,
            headers: { "retry-after": initializes < initializeLimitAt ? "0" : initializeLimit },
          });
        }
        if (!reachable && serverName === "remote") {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new Error("Fixture request aborted", { cause: init.signal?.reason })),
              { once: true },
            );
          });
        }
      }
      if (message.id === undefined) {
        return new Response(null, { status: 202 });
      }
      let nextCursor: string | undefined;
      if (message.method === "tools/list" && serverName === "remote") {
        listRequests += 1;
        if (listRateLimit !== undefined) {
          return new Response("rate limited", {
            status: 429,
            ...(listRateLimit === null ? {} : { headers: { "retry-after": listRateLimit } }),
          });
        }
        nextCursor = (await listToolsGate) ?? undefined;
      }
      if (message.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: message.id, result: { content: [] } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "fixture", version: "1" },
              }
            : {
                ...(nextCursor ? { nextCursor } : {}),
                tools: [
                  {
                    name: serverName === "remote" ? remoteToolName : "healthy_tool",
                    inputSchema:
                      invalidListing && serverName === "remote"
                        ? { type: "array", items: { type: "number" } }
                        : { type: "object" },
                  },
                ],
              },
      });
    };
    const transport = new OpenClawStreamableHTTPClientTransport(
      new URL("https://mcp.invalid/mcp"),
      {
        fetch: oauthRequired
          ? withMcpOAuthBearer({
              fetchFn: fetchFixture,
              authFetchFn: fetchFixture,
              identity: oauthRequesterScope
                ? requesterMcpOAuthIdentity(
                    serverName,
                    "https://mcp.invalid/mcp",
                    oauthRequesterScope,
                  )
                : operatorMcpOAuthIdentity(serverName, "https://mcp.invalid/mcp", {
                    mcp: {
                      servers: { [serverName]: { url: "https://mcp.invalid/mcp", auth: "oauth" } },
                    },
                  }),
            })
          : fetchFixture,
      },
    );
    transports.push(transport);
    return {
      transport,
      description: "unreachable fixture",
      transportType: "streamable-http",
      connectionTimeoutMs: 30_000,
      requestTimeoutMs: 60_000,
      supportsParallelToolCalls: true,
    };
  });
});

it.each(["embedded", "native"])(
  "remembers %s OAuth-required startup until the credential owner changes",
  async (mode) => {
    await withOpenClawTestState({ prefix: "mcp-startup-oauth-" }, async () => {
      oauthRequired = true;
      reachable = true;
      const catalogFor = async (runtime: SessionMcpRuntime) => {
        if (mode === "embedded") {
          return runtime.getCatalog();
        }
        const view = await acquireNativeMcpServer(runtime, "remote", {
          capabilityContext: {},
          capabilities: {},
          roots: { roots: [] },
          assertCurrent() {},
        }).catch(() => undefined);
        if (!view) {
          return runtime.getCatalog();
        }
        try {
          return await view.runtime.getCatalog();
        } finally {
          await view.release();
        }
      };
      const first = makeRuntime();
      const denied = await catalogFor(first);
      expect(toolNames(denied)).toEqual([]);
      expect(denied.diagnostics?.[0]?.message).toContain("Sign in from Settings");
      await vi.advanceTimersByTimeAsync(86_400_000);
      for (let index = 0; index < 8; index++) {
        expect(toolNames(await catalogFor(makeRuntime()))).toEqual([]);
      }
      const otherWorkspace = createSessionMcpRuntime({
        sessionId: "other-workspace",
        workspaceDir: "/other-workspace",
        agentDir: "/other-agent",
        cfg: { mcp: { servers: { remote: remoteServer } } },
      });
      runtimes.push(otherWorkspace);
      expect(toolNames(await catalogFor(otherWorkspace))).toEqual([]);
      expect(initializes).toBe(1);
      expect(transports).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);

      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("other", remoteServer.url),
        "synthetic-other",
      );
      expect(toolNames(await first.getCatalog())).toEqual([]);
      expect(initializes).toBe(1);
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("remote", remoteServer.url),
        "synthetic-remote",
      );
      expect(toolNames(await catalogFor(first))).toEqual(["probe"]);
      expect(toolNames(await catalogFor(makeRuntime()))).toEqual(["probe"]);
      expect(toolNames(await catalogFor(otherWorkspace))).toEqual(["probe"]);
      expect(initializes).toBe(4);
    });
  },
);

it("waits for sign-in when a prior OAuth refresh has an uncertain outcome", async () => {
  await withOpenClawTestState({ prefix: "mcp-fenced-refresh-" }, async () => {
    oauthRequired = true;
    reachable = true;
    const identity = operatorMcpOAuthIdentity("remote", remoteServer.url);
    seedMcpOAuthStoreForTest(identity.storeKey, {
      refreshClaim: "synthetic-claim",
      tokens: {
        access_token: "synthetic-old",
        refresh_token: "synthetic-refresh",
        token_type: "Bearer",
        issuer: "https://auth.example.test",
      },
    });
    const first = makeRuntime();
    const denied = await first.getCatalog();
    expect(denied.diagnostics?.[0]?.message).toContain("uncertain");
    expect(denied.diagnostics?.[0]?.promptMessage).toContain("Sign in from Settings");
    await vi.advanceTimersByTimeAsync(601_000);
    expect(toolNames(await makeRuntime().getCatalog())).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(transports).toHaveLength(1);
    expect(initializes).toBe(0);

    await withMcpOAuthProviderForTest(
      { identity, replaceAuthorization: true },
      async (provider) => {
        await provider.saveTokens({
          access_token: "synthetic-new",
          token_type: "Bearer",
          expires_in: 3600,
          issuer: "https://auth.example.test",
        });
      },
    );
    expect(toolNames(await first.getCatalog())).toEqual(["probe"]);
  });
});

it.each(["operator", "requester"] as const)(
  "keeps %s OAuth recovery in initial and backed-off model notices",
  async (principal) => {
    await withOpenClawTestState({ prefix: "mcp-long-oauth-" }, async () => {
      oauthRequired = true;
      reachable = true;
      const serverName = "<".repeat(120);
      const url = "https://mcp.invalid/mcp";
      const scope = principal === "requester" ? { requesterSenderId: "synthetic" } : undefined;
      oauthRequesterScope = scope;
      const identity = scope
        ? requesterMcpOAuthIdentity(serverName, url, scope)
        : operatorMcpOAuthIdentity(serverName, url, {
            mcp: { servers: { [serverName]: { url, auth: "oauth" } } },
          });
      const servers = { [serverName]: { url, auth: "oauth" as const } };
      const first = await makeRuntime(url, scope, servers).getCatalog();
      const second = await makeRuntime(url, scope, servers).getCatalog();
      const guidance = scope ? "Reconnect from the channel" : "Sign in from Settings";
      expect(second.diagnostics?.[0]?.message).toBe(first.diagnostics?.[0]?.message);
      for (const catalog of [first, second]) {
        const diagnostic = catalog.diagnostics?.[0];
        expect(diagnostic?.message).toContain(serverName);
        expect(diagnostic?.promptMessage).toContain(guidance);
        expect(diagnostic?.promptMessage).not.toContain(serverName);
        const fragments = buildMcpDiagnosticPromptFragments(catalog.diagnostics ?? []);
        const legacy = fragments.map((fragment) => fragment.text).join("\n\n");
        const escaped = projectRuntimeContextFragments(fragments);
        expect(legacy).toContain(guidance);
        expect(escaped).toContain(guidance);
        if (principal === "operator") {
          expect(legacy).toContain("ask the agent to connect in a direct chat");
          expect(escaped).toContain("ask the agent to connect in a direct chat");
        }
        expect(legacy.length).toBeLessThanOrEqual(2_000);
        expect(escaped.length).toBeLessThanOrEqual(2_000);
      }
      expect(initializes).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(
        `MCP server "${serverName}" requires OAuth authorization.`,
      );
      await saveMcpOAuthAccessTokenForTest(identity, "synthetic-token");
      const recovered = await makeRuntime(url, scope, servers).getCatalog();
      expect(recovered.diagnostics ?? []).toEqual([]);
      expect(buildMcpDiagnosticPromptFragments(recovered.diagnostics ?? [])).toEqual([]);
    });
  },
);

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await disposeAllSessionMcpRuntimes();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const remoteServer = { url: "https://mcp.invalid/mcp" };
function makeRuntime(
  url = remoteServer.url,
  requesterScope?: SessionMcpRequesterScope,
  servers: NonNullable<OpenClawConfig["mcp"]>["servers"] = { remote: { url } },
) {
  const runtime = createSessionMcpRuntime({
    sessionId: `run-${runtimes.length}`,
    workspaceDir: "/workspace",
    requesterScope,
    cfg: { mcp: { servers } },
  });
  runtimes.push(runtime);
  return runtime;
}

const toolNames = (catalog: Awaited<ReturnType<SessionMcpRuntime["getCatalog"]>>) =>
  catalog.tools.map((tool) => tool.toolName);

const failureCode = (catalog: Awaited<ReturnType<SessionMcpRuntime["getCatalog"]>>) =>
  readMcpCatalogFailureCode(catalog.diagnostics![0]!);

function expectRateLimited(catalog: Awaited<ReturnType<SessionMcpRuntime["getCatalog"]>>) {
  expect(catalog.diagnostics?.[0]?.message).toContain("HTTP 429");
  expect(catalog.diagnostics?.[0]).not.toHaveProperty("errorCode");
  expect(failureCode(catalog)).toBe("mcp-service-unavailable");
}

async function discover(runtime: SessionMcpRuntime) {
  let settled = false;
  const started = Date.now();
  const pending = runtime.getCatalog().finally(() => {
    settled = true;
  });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  if (!settled) {
    await vi.advanceTimersToNextTimerAsync();
  }
  return { catalog: await pending, waitedMs: Date.now() - started };
}

it("keeps an active handshake deadline when other servers recover at the cache limit", async () => {
  const startup = (server: string) =>
    createMcpStartupBackoff({
      identity: ["/workspace", undefined, undefined, server, "config"],
      signal: new AbortController().signal,
      runScoped: true,
      recoveryRetryMs: 5_000,
    });
  try {
    const limited = startup("limited");
    const deadline = performance.now() + 120_000;
    const terminal = {
      message: expect.stringMatching(/invalid initialize result.*HTTP 429/),
      retryAfterMs: deadline,
      errorCode: undefined,
    };
    await expect(
      limited.connect(async () => {
        recordMcpInitializeRetryDeadline(deadline);
        throw new Error("invalid initialize result");
      }, "streamable-http"),
    ).rejects.toMatchObject(terminal);
    expect(limited.get()).toMatchObject(terminal);
    limited.dispose();
    expect(startup("limited").get()?.retryAfterMs).toBe(deadline);
    for (let i = 0; i < 1_024; i++) {
      await startup(`recovered-${i}`).connect(async () => {
        recordMcpInitializeRetryDeadline(performance.now() + 1);
        vi.advanceTimersByTime(1);
      }, "streamable-http");
    }
    expect(startup("limited").get()?.retryAfterMs).toBe(deadline);
  } finally {
    resetMcpStartupBackoff();
  }
});

it("keeps the server deadline when connection timeout interrupts an initialize retry", async () => {
  reachable = true;
  initializeLimit = "120";
  initializeLimitAt = 2;
  const first = makeRuntime();
  const pending = first.getCatalog();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(30_000);
  expectRateLimited(await pending);
  expect(initializes).toBe(2);
  await first.dispose();

  initializeLimit = undefined;
  await vi.advanceTimersByTimeAsync(89_999);
  const next = makeRuntime();
  expect(toolNames(await next.getCatalog())).toEqual([]);
  expect(initializes).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  await discover(next);
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames(await next.getCatalog())).toEqual(["probe"]);
  expect(initializes).toBe(3);
});

it.each(["embedded", "native"] as const)(
  "honors a final initialize Retry-After after disposing a %s session",
  async (mode) => {
    reachable = true;
    initializeLimit = "120";
    const first = makeRuntime();
    if (mode === "native") {
      await expect(
        acquireNativeMcpServer(first, "remote", {
          capabilityContext: {},
          capabilities: {},
          roots: { roots: [] },
          assertCurrent() {},
        }),
      ).rejects.toThrow();
    }
    expectRateLimited(await first.getCatalog());
    expect(initializes).toBe(3);
    expect(listRequests).toBe(0);
    await first.dispose();
    initializeLimit = undefined;
    const next = makeRuntime();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(toolNames(await next.getCatalog())).toEqual([]);
    expect(initializes).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    await discover(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(toolNames(await next.getCatalog())).toEqual(["probe"]);
    expect(initializes).toBe(4);
    expect(listRequests).toBe(1);
  },
);

it.each([
  ...(["embedded", "native"] as const).flatMap((mode) =>
    (["seconds", "date", "invalid", "missing"] as const).map((header) => ({
      mode,
      nextMode: mode,
      header,
    })),
  ),
  { mode: "embedded", nextMode: "native", header: "seconds" } as const,
  { mode: "native", nextMode: "embedded", header: "seconds" } as const,
])(
  "preserves a $mode-to-$nextMode listing cooldown with a $header Retry-After header",
  async ({ mode, nextMode, header }) => {
    const discoverFor = async (
      runtime: SessionMcpRuntime,
      selectedMode = nextMode,
      requireNativeListing = false,
      expectUnavailable = true,
    ) => {
      if (selectedMode === "embedded") {
        return discover(runtime);
      }
      const started = Date.now();
      const listedBefore = listRequests;
      const acquiring = acquireNativeMcpServer(runtime, "remote", {
        capabilityContext: {},
        capabilities: {},
        roots: { roots: [] },
        assertCurrent() {},
      });
      const view = expectUnavailable ? await acquiring.catch(() => undefined) : await acquiring;
      if (requireNativeListing) {
        expect(listRequests).toBe(listedBefore + 1);
      }
      try {
        return {
          catalog: await (view?.runtime ?? runtime).getCatalog(),
          waitedMs: Date.now() - started,
        };
      } finally {
        await view?.release();
      }
    };
    reachable = true;
    listRateLimit =
      header === "seconds"
        ? "30"
        : header === "date"
          ? new Date(Date.now() + 30_000).toUTCString()
          : header === "invalid"
            ? "invalid"
            : null;
    const delay = header === "seconds" || header === "date" ? 30_000 : 5_000;
    const first = makeRuntime();
    const failed = await discoverFor(first, mode, mode === "native");
    expect(failed.waitedMs).toBe(0);
    expectRateLimited(failed.catalog);
    expect(failed.catalog.diagnostics?.[0]?.message).toContain("server unavailable; retry after");
    expect(listRequests).toBe(1);
    expect(initializes).toBe(1);
    await first.dispose();

    const next = makeRuntime();
    const inherited = (await discoverFor(next)).catalog;
    expect(toolNames(inherited)).toEqual([]);
    expectRateLimited(inherited);
    expect(initializes).toBe(1);
    listRateLimit = undefined;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(toolNames((await discoverFor(next)).catalog)).toEqual([]);
    expect(listRequests).toBe(1);
    expect(initializes).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const recovered = await discoverFor(next, nextMode, false, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(toolNames(nextMode === "native" ? recovered.catalog : await next.getCatalog())).toEqual([
      "probe",
    ]);
    expect(listRequests).toBe(2);
    expect(initializes).toBe(2);
  },
);

it("holds explicit listings during a shared cooldown without blocking cached tools", async () => {
  reachable = true;
  const first = makeRuntime();
  const sibling = makeRuntime();
  await first.getCatalog();
  await sibling.getCatalog();
  listRateLimit = "30";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(first.listTools!("remote")).rejects.toThrow("HTTP 429");
    await expect(sibling.listTools!("remote")).rejects.toThrow("server unavailable; retry after");
    if (attempt < 2) {
      await vi.advanceTimersByTimeAsync(30_000);
    }
  }
  listRateLimit = undefined;
  await first.callTool("remote", "probe", {});
  await sibling.callTool("remote", "probe", {});
  expect(listRequests).toBe(5);
  expect(initializes).toBe(2);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(sibling.listTools!("remote")).resolves.toMatchObject({
    tools: [expect.objectContaining({ name: "probe" })],
  });
  expect(listRequests).toBe(6);
});

it("shares the cooldown with a native view that stays acquired", async () => {
  reachable = true;
  const embedded = makeRuntime();
  await embedded.getCatalog();
  const native = makeRuntime();
  const view = await acquireNativeMcpServer(native, "remote", {
    capabilityContext: {},
    capabilities: {},
    roots: { roots: [] },
    assertCurrent() {},
  });
  const options = { signal: new AbortController().signal, assertCurrent() {} };
  try {
    listRateLimit = "30";
    await expect(view.listTools(undefined, options)).rejects.toThrow("HTTP 429");
    listRateLimit = undefined;
    await expect(embedded.listTools!("remote")).rejects.toThrow("server unavailable; retry after");
    await expect(view.listTools(undefined, options)).rejects.toThrow(
      "server unavailable; retry after",
    );
    await expect(view.callTool({ name: "probe", arguments: {} }, options)).resolves.toMatchObject({
      kind: "complete",
    });
    expect(listRequests).toBe(3);
    expect(initializes).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(view.listTools(undefined, options)).resolves.toMatchObject({
      tools: [expect.objectContaining({ name: "probe" })],
    });
    expect(listRequests).toBe(4);
  } finally {
    await view.release();
  }
});

it("checks a sibling's cooldown before requesting another tool page", async () => {
  reachable = true;
  const first = makeRuntime();
  const sibling = makeRuntime();
  expect(toolNames(await first.getCatalog())).toEqual(["probe"]);
  await sibling.getCatalog();

  const page = Promise.withResolvers<string>();
  listToolsGate = page.promise;
  remoteToolName = "partial";
  transports[0]!.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await vi.advanceTimersByTimeAsync(0);
  await discover(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(listRequests).toBe(3);

  listRateLimit = "30";
  await expect(sibling.listTools!("remote")).rejects.toThrow("HTTP 429");
  listRateLimit = undefined;
  listToolsGate = undefined;
  page.resolve("more");
  await vi.advanceTimersByTimeAsync(0);

  expect(listRequests).toBe(4);
  const held = await first.getCatalog();
  expect(held.diagnostics?.[0]?.message).toContain("HTTP 429");
  expect(toolNames(held)).toEqual(["probe"]);
  await first.callTool("remote", "probe", {});

  remoteToolName = "replacement";
  await vi.advanceTimersByTimeAsync(29_999);
  await discover(first);
  expect(listRequests).toBe(4);
  await vi.advanceTimersByTimeAsync(1);
  await discover(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames(await first.getCatalog())).toEqual(["replacement"]);
  expect(listRequests).toBe(5);
  expect(initializes).toBe(2);
});

it("holds connected catalog refreshes during a shared cooldown without blocking cached tools", async () => {
  reachable = true;
  const first = makeRuntime();
  const sibling = makeRuntime();
  expect(toolNames(await first.getCatalog())).toEqual(["probe"]);
  expect(toolNames(await sibling.getCatalog())).toEqual(["probe"]);
  const notify = (index: number) =>
    transports[index]!.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  listRateLimit = "30";
  notify(0);
  await vi.advanceTimersByTimeAsync(0);
  await discover(first);
  await vi.advanceTimersByTimeAsync(0);
  expect((await first.getCatalog()).diagnostics?.[0]?.message).toContain("HTTP 429");
  expect(listRequests).toBe(3);

  listRateLimit = undefined;
  remoteToolName = "replacement";
  notify(0);
  notify(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames((await discover(first)).catalog)).toEqual(["probe"]);
  expect(toolNames((await discover(sibling)).catalog)).toEqual(["probe"]);
  await vi.advanceTimersByTimeAsync(0);
  await first.callTool("remote", "probe", {});
  await sibling.callTool("remote", "probe", {});
  expect(listRequests).toBe(3);
  expect(initializes).toBe(2);

  await vi.advanceTimersByTimeAsync(30_000);
  await discover(first);
  await discover(sibling);
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames(await first.getCatalog())).toEqual(["replacement"]);
  expect(toolNames(await sibling.getCatalog())).toEqual(["replacement"]);
  expect(listRequests).toBe(5);
  expect(initializes).toBe(2);
});

it.each(["connection", "listing"] as const)(
  "keeps %s failures stable while recovering without stalling healthy siblings",
  async (failure) => {
    reachable = failure === "listing";
    invalidListing = failure === "listing";
    const runtime = makeRuntime(undefined, undefined, {
      remote: remoteServer,
      healthy: { url: "https://healthy.invalid/mcp" },
    });
    const failed = await discover(runtime);
    expect(failed.waitedMs).toBe(failure === "connection" ? 30_000 : 0);
    expect(toolNames(failed.catalog)).toEqual(["healthy_tool"]);
    const diagnostics = structuredClone(failed.catalog.diagnostics);
    expect(diagnostics).toEqual([expect.objectContaining({ serverName: "remote" })]);
    expect(failureCode(failed.catalog)).toBe(
      failure === "connection" ? "mcp-service-unavailable" : undefined,
    );
    vi.setSystemTime(Date.now() + (failure === "connection" ? 600_000 : -600_000));
    expect((await runtime.getCatalog()).diagnostics).toEqual(diagnostics);

    reachable = true;
    invalidListing = false;
    const listing = Promise.withResolvers<void>();
    listToolsGate = listing.promise;
    await vi.advanceTimersByTimeAsync(4_999);
    expect((await discover(runtime)).waitedMs).toBe(0);
    expect(initializes).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    const turn = await discover(runtime);
    expect(turn).toMatchObject({ waitedMs: 0, catalog: { diagnostics } });
    listing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const recovered = await runtime.getCatalog();
    expect(toolNames(recovered)).toEqual(["healthy_tool", "probe"]);
    expect(recovered.diagnostics ?? []).toEqual([]);
    expect(toolNames(turn.catalog)).toEqual(["healthy_tool"]);
    expect(initializes).toBe(3);
  },
);

it("refreshes a connected session while a sibling with the same startup key is unavailable", async () => {
  reachable = true;
  const healthy = makeRuntime();
  const before = await healthy.getCatalog();
  expect(toolNames(before)).toEqual(["probe"]);
  const transport = transports[0]!;

  reachable = false;
  const failed = await discover(makeRuntime());
  expect(failed.waitedMs).toBe(30_000);
  expect(failed.catalog.diagnostics?.[0]?.message).toContain("server unavailable");

  remoteToolName = "replacement";
  const listing = Promise.withResolvers<void>();
  listToolsGate = listing.promise;
  transport.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames(await healthy.getCatalog())).toEqual(["probe"]);
  let called = false;
  const calling = healthy.callTool("remote", "probe", {}).then(() => {
    called = true;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(called).toBe(true);
  } finally {
    listing.resolve();
    await calling;
  }
  await vi.advanceTimersByTimeAsync(0);
  const refreshed = await healthy.getCatalog();
  expect(toolNames(refreshed)).toEqual(["replacement"]);
  expect(refreshed.diagnostics).toBeUndefined();
  expect(initializes).toBe(2);
  expect(toolNames(before)).toEqual(["probe"]);
});

it("clears inherited failure cooldowns when the live runtime is explicitly reloaded", async () => {
  await bindSessionMcpRuntimeTestScheduler();
  const params = {
    workspaceDir: "/workspace",
    agentDir: "/agent",
    cfg: { mcp: { servers: { remote: remoteServer } } },
  };
  const first = await acquireSessionMcpRuntime({ ...params, sessionId: "first" });
  const second = await acquireSessionMcpRuntime({ ...params, sessionId: "second" });
  try {
    await discover(first.runtime);
    expect((await discover(second.runtime)).waitedMs).toBe(0);
    reachable = true;
    await reloadSessionMcpRuntimes({ cfg: params.cfg });
    const reloaded = await second.runtime.getCatalog();
    expect(toolNames(reloaded)).toEqual(["probe"]);
  } finally {
    first.releaseLease();
    second.releaseLease();
  }
});

it("doubles background retry intervals to ten minutes and resets after recovery", async () => {
  const runtime = makeRuntime();
  const first = await discover(runtime);
  expect(first.waitedMs).toBe(30_000);
  expect(failureCode(first.catalog)).toBe("mcp-service-unavailable");
  const inherited = await discover(makeRuntime());
  expect(inherited.waitedMs).toBe(0);
  expect(failureCode(inherited.catalog)).toBe("mcp-service-unavailable");
  await vi.advanceTimersByTimeAsync(4_999);
  expect((await discover(runtime)).waitedMs).toBe(0);
  expect(initializes).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  for (const delay of [60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
    expect((await discover(runtime)).waitedMs).toBe(0);
    if (delay === 60_000) {
      expect(initializes).toBe(2);
      await vi.advanceTimersByTimeAsync(25_000);
      expect((await discover(makeRuntime())).waitedMs).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
    } else {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const failed = await discover(runtime);
    if (delay === 60_000) {
      expect(warn).toHaveBeenCalledTimes(2);
    }
    expect(failed.catalog.diagnostics?.[0]?.message).toContain(
      `server unavailable; retry after ${new Date(Date.now() + delay).toISOString()}. Check server reachability`,
    );
    const attempts = initializes;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect((await discover(makeRuntime())).waitedMs).toBe(0);
    expect(initializes).toBe(attempts);
    await vi.advanceTimersByTimeAsync(1);
  }
  reachable = true;
  expect((await discover(runtime)).waitedMs).toBe(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(toolNames(await runtime.getCatalog())).toEqual(["probe"]);
  reachable = false;
  const failedAgain = await discover(makeRuntime());
  expect(failedAgain.waitedMs).toBe(30_000);
  expect(failedAgain.catalog.diagnostics?.[0]?.message).toContain(
    new Date(Date.now() + 5_000).toISOString(),
  );
});

it("preserves known failure when a session retires during a background retry", async () => {
  const runtime = makeRuntime();
  await discover(runtime);
  await vi.advanceTimersByTimeAsync(5_000);
  expect((await discover(runtime)).waitedMs).toBe(0);
  await runtime.dispose();
  expect((await discover(makeRuntime())).waitedMs).toBe(0);
});

it("shares a single failed startup across concurrent sessions", async () => {
  const pending = Promise.all(Array.from({ length: 4 }, () => makeRuntime().getCatalog()));
  await vi.advanceTimersByTimeAsync(30_000);
  const catalogs = await pending;
  expect(
    catalogs.every((catalog) => catalog.diagnostics?.[0]?.message.includes("unavailable")),
  ).toBe(true);
  expect(initializes).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

it.each([
  {
    change: "configuration",
    url: "https://changed.invalid/mcp",
    requesterScope: undefined,
    reset: () => reloadSessionMcpRuntimes({ cfg: {} }),
  },
  {
    change: "requester",
    url: undefined,
    requesterScope: { requesterSenderId: "alice" },
    reset: disposeAllSessionMcpRuntimes,
  },
])(
  "isolates $change failures and resets them on explicit reload",
  async ({ url, requesterScope, reset }) => {
    await discover(makeRuntime());
    expect((await discover(makeRuntime())).waitedMs).toBe(0);
    expect((await discover(makeRuntime(url, requesterScope))).waitedMs).toBe(30_000);
    expect((await discover(makeRuntime(url, requesterScope))).waitedMs).toBe(0);
    await reset();
    expect((await discover(makeRuntime(url, requesterScope))).waitedMs).toBe(30_000);
    expect(initializes).toBe(3);
  },
);
