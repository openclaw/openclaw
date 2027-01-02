import fsSync from "node:fs";
import fs from "node:fs/promises";
import nodePath from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { saveMediaBuffer } from "../media/store.js";
import { createPluginRuntimeMock } from "../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { createStartAccountContext } from "../plugin-sdk/test-helpers/start-account-context.js";
import { createPluginStateRuntimeStores } from "../plugin-state/plugin-state-store.js";
import { registerPluginHttpRoute } from "../plugins/http-registry.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  AUTH_NONE,
  AUTH_TOKEN,
  sendRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";
import type { GatewayHttpServerOptions } from "./server-http.types.js";
import {
  createGatewayPluginRequestHandler,
  shouldEnforceGatewayAuthForPluginPath,
} from "./server/plugins-http.js";
import { findMatchingPluginHttpRoutes } from "./server/plugins-http/route-match.js";

type Request = Parameters<typeof sendRequest>[1];
type ServerOptions = Parameters<typeof withGatewayServer>[0];
type Check = (
  path: string,
  status: number,
  options?: Omit<Request, "path"> & { body?: unknown },
) => ReturnType<typeof sendRequest>;

function withUiServer(
  run: (check: Check) => Promise<void>,
  overrides: ServerOptions["overrides"] = {},
  resolvedAuth = AUTH_NONE,
) {
  return withGatewayServer({
    prefix: "control-ui",
    resolvedAuth,
    overrides: { controlUiEnabled: true, controlUiBasePath: "", ...overrides },
    run: async (server) =>
      run(async (path: string, status: number, { body, ...options }: Parameters<Check>[2] = {}) => {
        const response = await sendRequest(server, { path, ...options });
        expect(response.res.statusCode, `${options.method ?? "GET"} ${path}`).toBe(status);
        if (body !== undefined) {
          expect(response.getBody()).toEqual(body);
        }
        return response;
      }),
  });
}

function withUiRoot(
  run: (check: Check, root: string) => Promise<void>,
  configure: (root: string) => ServerOptions["overrides"] | Promise<ServerOptions["overrides"]>,
) {
  return withTempDir("openclaw-http-ui-", async (directory) => {
    const root = await fs.realpath(directory);
    await fs.writeFile(nodePath.join(root, "index.html"), "<html>spa fallback</html>\n");
    await fs.mkdir(nodePath.join(root, "assets"));
    await fs.writeFile(nodePath.join(root, "assets", "app.js"), "// synthetic asset\n");
    await withUiServer((check) => run(check, root), {
      controlUiRoot: { kind: "resolved", path: root },
      ...(await configure(root)),
    });
  });
}

it.each([
  { basePath: "", enabled: true },
  { basePath: "/console/", enabled: false },
])("authenticates media at $basePath with UI enabled=$enabled", ({ basePath, enabled }) =>
  withUiServer(
    async (check) => {
      const base = basePath.replace(/\/$/, "");
      const media = await saveMediaBuffer(
        createSolidPngBuffer(4, 2, { r: 24, g: 64, b: 128 }),
        "image/png",
      );
      const query = new URLSearchParams({ meta: "1", source: `media://inbound/${media.id}` });
      const mediaPath = `${base}/__openclaw__/assistant-media?${query}`;
      for (const [method, path] of [
        ["GET", mediaPath],
        ["POST", `${mediaPath}&allow=1`],
      ] as const) {
        await check(path, 401, { method });
        await check(`${path}&token=${AUTH_TOKEN.token}`, 401, { method });
      }
      const metadata = await check(mediaPath, 200, {
        authorization: `Bearer ${AUTH_TOKEN.token}`,
      });
      expect(JSON.parse(metadata.getBody())).toMatchObject({
        available: true,
        mimeType: "image/png",
        mediaTicket: expect.any(String),
      });
      await check(`${base}/avatar/main?meta=1`, enabled ? 401 : 404);
      if (!enabled) {
        await check(`${base}/`, 404);
      }
    },
    { controlUiEnabled: enabled, controlUiBasePath: basePath },
    AUTH_TOKEN,
  ),
);

it.each(["token", "password", "trusted-proxy"] as const)(
  "rejects query credentials but accepts bearer media reads in %s mode",
  async (mode) => {
    const address = "127.0.0.1";
    const secret = "media-test-credential";
    await withUiServer(
      async (check) => {
        if (mode === "trusted-proxy") {
          const cfg = { gateway: { trustedProxies: [address] } };
          setRuntimeConfigSnapshot(cfg, cfg);
        }
        const file = await saveMediaBuffer(Buffer.from("preview"), "text/plain");
        const path = `/__openclaw__/assistant-media?meta=1&source=media://inbound/${file.id}`;
        const local = { remoteAddress: address };
        await check(`${path}&token=${secret}`, 401, local);
        const bearer = { ...local, authorization: `Bearer ${secret}` };
        await check(`${path}&token=ignored`, 200, bearer);
        const preview = { ...local, headers: { "sec-fetch-site": "same-origin" } };
        await check(`${path}&token=${secret}`, 401, preview);
      },
      {},
      mode === "trusted-proxy"
        ? {
            mode,
            trustedProxy: { userHeader: "x-test-user" },
            password: secret,
            allowTailscale: false,
          }
        : { mode, [mode]: secret, allowTailscale: false },
    );
  },
);

it("rejects UI POST before startup fallback", () =>
  withUiServer(
    async (check) => {
      const response = await check("/ui", 404, { method: "POST", body: "Not Found" });
      expect(response.setHeader).toHaveBeenCalledWith(
        "Permissions-Policy",
        "camera=(self), microphone=*, geolocation=*, clipboard-write=*",
      );
    },
    { isStartupPluginRuntimeReady: () => false },
  ));

it.each(["", "/console/"])("leaves unclaimed media writes to startup at base %j", (basePath) =>
  withUiServer(
    async (check) => {
      const base = basePath.replace(/\/$/, "");
      for (const query of ["meta=1", "allow=1", "meta=1&allow=0"]) {
        await check(`${base}/__openclaw__/assistant-media?${query}&source=missing.png`, 503, {
          method: "POST",
          body: "Plugin runtime is starting",
        });
      }
    },
    { controlUiBasePath: basePath, isStartupPluginRuntimeReady: () => false },
    AUTH_TOKEN,
  ),
);

it("applies dashboard enablement to subsequent requests without replacing the listener", async () => {
  let enabled: boolean | undefined = false;
  await withUiRoot(
    async (check) => {
      for (const next of [false, true, false, undefined]) {
        enabled = next;
        for (const path of ["/", "/chat", "/assets/app.js", "/control-ui-config.json"]) {
          await check(path, enabled === false ? 404 : 200);
        }
        await check("/healthz", 200);
      }
    },
    () => ({
      controlUiEnabled: undefined,
      getRuntimeConfig: () => ({ gateway: { controlUi: { enabled } } }),
    }),
  );
});

it("resolves identity for documents and bootstrap, not assets", () =>
  withUiRoot(
    async (check, workspace) => {
      const identityRuntime = await import("../agents/identity-file-runtime.js");
      const prepareIdentity = vi.spyOn(identityRuntime, "prepareIdentityFile");
      const realpath = vi.spyOn(fsSync, "realpathSync");
      onTestFinished(() => {
        prepareIdentity.mockRestore();
        realpath.mockRestore();
      });
      const identityReads = () =>
        realpath.mock.calls.filter(([file]) => nodePath.basename(String(file)) === "IDENTITY.md");
      await check("/assets/app.js", 200);
      await check("/assets/app.js", 200, { method: "HEAD", body: "" });
      expect(identityReads()).toHaveLength(0);
      expect(prepareIdentity).not.toHaveBeenCalled();

      for (const path of ["/", "/chat"]) {
        const response = await check(path, 200);
        for (const fragment of [
          'data-openclaw-bootstrap-config="',
          "&quot;assistantAgentId&quot;:&quot;research&quot;",
          "&quot;assistantName&quot;:&quot;Synthetic assistant&quot;",
        ]) {
          expect(response.getBody()).toContain(fragment);
        }
        expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
      }

      const bootstrap = await check("/control-ui-config.json", 200);
      expect(JSON.parse(bootstrap.getBody())).toMatchObject({
        assistantAgentId: "research",
        assistantName: "Synthetic assistant",
      });
      expect(prepareIdentity).toHaveBeenCalledWith(nodePath.join(workspace, "IDENTITY.md"));
      expect(identityReads()).toHaveLength(0);
    },
    async (workspace) => {
      await fs.writeFile(nodePath.join(workspace, "IDENTITY.md"), "- Name: Synthetic assistant\n");
      return {
        getRuntimeConfig: () => ({
          agents: {
            ownership: "explicit",
            entries: { ops: {}, research: { workspace } },
            defaults: { systemAgent: { agentId: "research" } },
          },
        }),
      };
    },
  ));
it("serves marketplace documents without claiming plugin HTTP routes", () =>
  withUiRoot(
    async (check) => {
      const browserRequest: Check = (path, status, options) =>
        check(path, status, { headers: { accept: "text/html" }, ...options });
      const documentPaths = ["", "/", "/ch_bWF0cml4", "/local_bWVtb3J5"].map(
        (path) => `/plugins${path}`,
      );
      for (const pathname of documentPaths) {
        await browserRequest(pathname, 200, { body: expect.stringContaining("spa fallback") });
        await browserRequest(pathname, 200, { method: "HEAD", body: "" });
      }
      for (const [path, method, accept] of [
        ...documentPaths.flatMap((pathname) => [
          [pathname, "GET", "application/json"] as const,
          [pathname, "GET", "text/html;q=0"] as const,
          [pathname, "POST", "text/html"] as const,
        ]),
        ...["/plugins/unclaimed", "/plugins/ch_a", "/plugins/ch_bWF0cml4/extra"].map(
          (pathname) => [pathname, "GET", "text/html"] as const,
        ),
      ]) {
        await browserRequest(path, 404, { method, headers: { accept }, body: "Not Found" });
      }
      await browserRequest("/plugins/webhook", 202, { body: "plugin response" });
      await browserRequest("/settings/plugins", 200, {
        body: expect.stringContaining("spa fallback"),
      });
    },
    () => ({
      handlePluginRequest: async (req, res) => {
        if (req.url !== "/plugins/webhook") {
          return false;
        }
        res.statusCode = 202;
        res.end("plugin response");
        return true;
      },
      shouldEnforcePluginGatewayAuth: () => false,
      isStartupPluginRuntimeReady: () => true,
    }),
  ));

it("keeps plugin recovery reachable after core preparation while sidecars are starting", () =>
  withUiRoot(
    async (check) => {
      await check("/settings/plugins", 200, { headers: { accept: "text/html" } });
    },
    () => ({
      getStartup: () => ({
        ok: false,
        status: "starting",
        uptimeMs: 1,
        pendingReason: "startup-sidecars",
      }),
      isRequestRuntimeReady: () => true,
      isStartupPluginRuntimeReady: () => false,
    }),
  ));

it.each(["/api/unknown", "/v1/unknown", "/assets/absent.js"])(
  "does not replace %s with a maintenance document",
  (path) =>
    withUiRoot(
      async (check) => {
        await check(path, 404, { headers: { accept: "text/html" } });
      },
      () => ({
        getStartup: () => ({
          ok: false,
          status: "starting",
          uptimeMs: 1,
          pendingReason: "startup-sidecars",
        }),
      }),
    ),
);

it("does not expose a maintenance document when Control UI is disabled", () =>
  withUiServer(
    async (check) => {
      await check("/", 404, { headers: { accept: "text/html" } });
    },
    {
      controlUiEnabled: false,
      getStartup: () => ({
        ok: false,
        status: "starting",
        uptimeMs: 1,
        pendingReason: "startup-sidecars",
      }),
    },
  ));

it.each([false, true])("retains proxy attribution rejection with core ready=%s", (coreReady) =>
  withUiRoot(
    async (check) => {
      const proxy = {
        remoteAddress: "127.0.0.1",
        headers: { accept: "text/html", "x-forwarded-for": "198.51.100.20" },
      };
      const denied = await check("/new", 403, proxy);
      expect(denied.getBody()).toContain('"type":"proxy_attribution_required"');
      const trusted = { gateway: { trustedProxies: ["127.0.0.1"] } };
      setRuntimeConfigSnapshot(trusted, trusted);
      await check("/new", 200, proxy);
      const revoked = { gateway: { trustedProxies: [] } };
      setRuntimeConfigSnapshot(revoked, revoked);
      const revokedResponse = await check("/new", 403, proxy);
      expect(revokedResponse.getBody()).toContain('"type":"proxy_attribution_required"');
    },
    () => ({
      isRequestRuntimeReady: () => coreReady,
      getStartup: () => ({
        ok: false,
        status: "starting",
        uptimeMs: 1,
        pendingReason: "startup-sidecars",
      }),
    }),
  ),
);

it.each([false, true])(
  "mounts the dashboard at root only for v2 tunnel requests (tunnel=%s)",
  (tunnel) =>
    withUiRoot(
      async (check) => {
        const base = tunnel ? "" : "/console";
        if (!tunnel) {
          await check("/", 404);
          await check("/assets/app.js", 404);
        }
        await check(`${base}/`, 200);
        await check(`${base}/new`, 200);
        const asset = await check(`${base}/assets/app.js`, 200);
        expect(asset.setHeader).toHaveBeenCalledWith(
          "Content-Type",
          expect.stringContaining("javascript"),
        );
        const bootstrap = await check(`${base}/control-ui-config.json`, 200);
        expect(JSON.parse(bootstrap.getBody()).basePath).toBe(base);
        await check("/", 404, { method: "POST" });
      },
      () => ({
        controlUiBasePath: "/console",
        ingressTransport: tunnel
          ? {
              kind: "openclaw-id-tunnel",
              clientIp: "192.0.2.1",
              peerKey: "test-peer",
              resolveChannel: () => ({ kind: "owner", peerKey: "test-peer" }),
            }
          : { kind: "ordinary" },
      }),
    ),
);

async function withStartedA2aGateway(params: {
  controlUiBasePath?: string;
  resolvedAuth?: ServerOptions["resolvedAuth"];
  getStartup?: GatewayHttpServerOptions["getStartup"];
  isStartupPluginRuntimeReady?: GatewayHttpServerOptions["isStartupPluginRuntimeReady"];
  beforeStart?: (registry: ReturnType<typeof createEmptyPluginRegistry>) => () => void;
  run: (ctx: {
    check: Check;
    registry: ReturnType<typeof createEmptyPluginRegistry>;
    root: string;
    getDispatcherLoads: () => number;
    stopAccount: () => Promise<void>;
  }) => Promise<void>;
}) {
  const a2aApi = await loadBundledPluginFacade<{
    a2aChannelPlugin: ChannelPlugin<{ accountId: string }>;
    resolveA2aChannelAccount: (input: { cfg: OpenClawConfig }) => { accountId: string };
    setA2aChannelRuntime: (runtime: PluginRuntime) => void;
  }>({
    pluginId: "a2a",
    artifactBasename: "api.js",
  });
  const cfg: OpenClawConfig = {
    gateway: {
      trustedProxies: [],
      ...(params.controlUiBasePath
        ? { controlUi: { enabled: true, basePath: params.controlUiBasePath } }
        : {}),
    },
    channels: {
      a2a: {
        enabled: true,
        peers: { hermes: { token: "a2a-test-token" } },
      },
    },
  };
  const registry = createEmptyPluginRegistry();
  const controller = new AbortController();
  let accountLifecycle: Promise<unknown> | undefined;
  let releaseBeforeStart: (() => void) | undefined;
  const stopAccount = async () => {
    controller.abort();
    await accountLifecycle;
    accountLifecycle = undefined;
  };
  onTestFinished(async () => {
    await stopAccount();
    releaseBeforeStart?.();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  let loadedPluginHandler: ReturnType<typeof createGatewayPluginRequestHandler> | undefined;
  let dispatcherLoads = 0;
  const handlePluginRequest: GatewayHttpServerOptions["handlePluginRequest"] = async (
    req,
    res,
    pathContext,
    dispatchContext,
  ) => {
    if (!loadedPluginHandler) {
      if (!pathContext || findMatchingPluginHttpRoutes(registry, pathContext).length === 0) {
        return false;
      }
      dispatcherLoads += 1;
      loadedPluginHandler = createGatewayPluginRequestHandler({
        registry,
        log: createSubsystemLogger("test/gateway-plugin-http"),
      });
    }
    return await loadedPluginHandler(req, res, pathContext, dispatchContext);
  };

  await withTempDir("openclaw-http-ui-", async (directory) => {
    const root = await fs.realpath(directory);
    await fs.writeFile(nodePath.join(root, "index.html"), "<html>spa fallback</html>\n");
    await fs.mkdir(nodePath.join(root, "assets"));
    await fs.writeFile(nodePath.join(root, "assets", "app.js"), "// synthetic asset\n");
    await withUiServer(
      async (check) => {
        setActivePluginRegistry(registry);
        releaseBeforeStart = params.beforeStart?.(registry);
        const stores = createPluginStateRuntimeStores("a2a", () => {});
        const runtime = createPluginRuntimeMock({
          config: { current: () => cfg },
          state: {
            openKeyedStore: stores.openKeyedStore,
            openKeyedStoreV2: stores.openKeyedStoreV2,
          },
        });
        a2aApi.setA2aChannelRuntime(runtime);
        const account = a2aApi.resolveA2aChannelAccount({ cfg });
        const accountCtx = createStartAccountContext({
          account,
          cfg,
          abortSignal: controller.signal,
        });
        accountLifecycle = Promise.resolve(
          a2aApi.a2aChannelPlugin.gateway!.startAccount!(accountCtx),
        );
        await vi.waitFor(
          () => expect(registry.httpRoutes.some((route) => route.path === "/a2a/v1")).toBe(true),
          { timeout: 15_000 },
        );
        await params.run({
          check,
          registry,
          root,
          getDispatcherLoads: () => dispatcherLoads,
          stopAccount,
        });
      },
      {
        controlUiRoot: { kind: "resolved", path: root },
        controlUiBasePath: params.controlUiBasePath ?? "",
        getRuntimeConfig: () => cfg,
        handlePluginRequest,
        getPluginRouteRegistry: () => registry,
        shouldEnforcePluginGatewayAuth: (pathContext) =>
          shouldEnforceGatewayAuthForPluginPath(registry, pathContext),
        getStartup: params.getStartup,
        isStartupPluginRuntimeReady: params.isStartupPluginRuntimeReady ?? (() => true),
      },
      params.resolvedAuth ?? AUTH_NONE,
    );
  });
}

it("uses the Gateway's live A2A routes even when the process registry is empty", async () => {
  await withStartedA2aGateway({
    run: async ({ check, registry, getDispatcherLoads }) => {
      setActivePluginRegistry(createEmptyPluginRegistry());
      try {
        const missing = await check("/a2a/v1/agent-card", 404);
        expect(JSON.parse(missing.getBody())).toEqual({ error: "Not found" });
        expect(getDispatcherLoads()).toBe(0);
      } finally {
        setActivePluginRegistry(registry);
      }
    },
  });
});

it("returns A2A JSON 404 for unknown /a2a/v1 subpaths before and after lazy plugin dispatch while preserving root UI assets", async () => {
  await withStartedA2aGateway({
    run: async ({ check, registry, root, getDispatcherLoads, stopAccount }) => {
      for (const headers of [undefined, { accept: "*/*" }] as const) {
        const missing = await check("/a2a/v1/agent-card", 404, { headers });
        expect(missing.setHeader).toHaveBeenCalledWith(
          "Content-Type",
          "application/json; charset=utf-8",
        );
        expect(missing.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
        expect(JSON.parse(missing.getBody())).toEqual({ error: "Not found" });
      }
      expect(getDispatcherLoads()).toBe(0);

      const missingAsset = await check("/a2a/v1/assets/chunk-next.js", 404);
      expect(missingAsset.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
      expect(JSON.parse(missingAsset.getBody())).toEqual({ error: "Not found" });
      await fs.writeFile(nodePath.join(root, "assets", "chunk-next.js"), "// next chunk\n");
      const recoveredAsset = await check("/a2a/v1/assets/chunk-next.js", 200);
      expect(recoveredAsset.end).toHaveBeenCalledWith(Buffer.from("// next chunk\n"));

      const assetBeforeLoad = await check("/a2a/v1/assets/app.js", 200);
      expect(assetBeforeLoad.end).toHaveBeenCalledWith(Buffer.from("// synthetic asset\n"));
      expect(getDispatcherLoads()).toBe(0);

      for (const discoveryPath of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
        const card = await check(discoveryPath, 200);
        expect(JSON.parse(card.getBody())).toMatchObject({
          supportedInterfaces: [expect.objectContaining({ protocolBinding: "JSONRPC" })],
        });
      }
      expect(getDispatcherLoads()).toBe(1);

      const missingAfterLoad = await check("/a2a/v1/agent-card", 404, {
        headers: { accept: "*/*" },
      });
      expect(JSON.parse(missingAfterLoad.getBody())).toEqual({ error: "Not found" });

      const assetAfterLoad = await check("/a2a/v1/assets/app.js", 200);
      expect(assetAfterLoad.end).toHaveBeenCalledWith(Buffer.from("// synthetic asset\n"));

      for (const [method, reqPath] of [
        ["POST", "/a2a/v1/agent-card"],
        ["GET", "/a2a/v1/.well-known/agent-card.json"],
        ["GET", "/a2a/v1"],
      ] as const) {
        const response = await check(reqPath, 404, { method });
        expect(JSON.parse(response.getBody())).toEqual({ error: "Not found" });
      }

      const unauthRpc = await check("/a2a/v1", 401, { method: "POST" });
      expect(JSON.parse(unauthRpc.getBody())).toMatchObject({
        error: expect.stringContaining("Unauthorized"),
      });

      for (const uiPath of ["/", "/settings", "/a2a/v10"]) {
        const page = await check(uiPath, 200, { headers: { accept: "*/*" } });
        expect(page.getBody()).toContain("spa fallback");
      }

      await stopAccount();
      expect(registry.httpRoutes).toEqual([]);
      await check("/.well-known/agent-card.json", 404);
      await check("/a2a/v1/agent-card", 200);
    },
  });
});

it("preserves a Control UI mounted below /a2a/v1 while returning A2A JSON 404 for unclaimed subpaths", async () => {
  await withStartedA2aGateway({
    controlUiBasePath: "/a2a/v1/dashboard",
    run: async ({ check }) => {
      const redirect = await check("/a2a/v1/dashboard", 302, { headers: { accept: "*/*" } });
      expect(redirect.setHeader).toHaveBeenCalledWith("Location", "/a2a/v1/dashboard/");

      const page = await check("/a2a/v1/dashboard/", 200, { headers: { accept: "*/*" } });
      expect(page.getBody()).toContain("spa fallback");

      const asset = await check("/a2a/v1/dashboard/assets/app.js", 200);
      expect(asset.end).toHaveBeenCalledWith(Buffer.from("// synthetic asset\n"));

      const missing = await check("/a2a/v1/agent-card", 404, { headers: { accept: "*/*" } });
      expect(JSON.parse(missing.getBody())).toEqual({ error: "Not found" });
    },
  });
});

it("keeps A2A startable alongside gateway-authenticated descendant plugin routes under /a2a/v1", async () => {
  await withStartedA2aGateway({
    resolvedAuth: AUTH_TOKEN,
    beforeStart: (registry) =>
      registerPluginHttpRoute({
        registry,
        path: "/a2a/v1/reports",
        auth: "gateway",
        match: "prefix",
        pluginId: "team-reports",
        source: "team-reports-http",
        throwOnFailure: true,
        handler: (_req, res) => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: true, surface: "reports" }));
          return true;
        },
      }),
    run: async ({ check }) => {
      await check("/a2a/v1/reports/daily", 401);

      const reports = await check("/a2a/v1/reports/daily", 200, {
        headers: { authorization: `Bearer ${AUTH_TOKEN.token}` },
      });
      expect(JSON.parse(reports.getBody())).toEqual({ ok: true, surface: "reports" });

      const missing = await check("/a2a/v1/agent-card", 404, { headers: { accept: "*/*" } });
      expect(JSON.parse(missing.getBody())).toEqual({ error: "Not found" });

      const card = await check("/.well-known/agent-card.json", 200);
      expect(JSON.parse(card.getBody())).toMatchObject({
        supportedInterfaces: [expect.objectContaining({ protocolBinding: "JSONRPC" })],
      });
    },
  });
});

it("keeps unknown /a2a/v1 probes as no-store JSON 404 during Gateway drain while preserving UI files and startup retry", async () => {
  let startupState: {
    ok: false;
    status: "draining" | "starting";
    uptimeMs: number;
    pendingReason?: string;
  } = {
    ok: false,
    status: "draining",
    uptimeMs: 10,
  };
  let pluginRuntimeReady = true;
  await withStartedA2aGateway({
    getStartup: () =>
      startupState.status === "draining"
        ? { ok: false, status: "draining", uptimeMs: startupState.uptimeMs }
        : {
            ok: false,
            status: "starting",
            uptimeMs: startupState.uptimeMs,
            pendingReason: startupState.pendingReason ?? "startup-sidecars",
          },
    isStartupPluginRuntimeReady: () => pluginRuntimeReady,
    run: async ({ check }) => {
      for (const headers of [undefined, { accept: "*/*" }, { accept: "text/html" }] as const) {
        const missing = await check("/a2a/v1/agent-card", 404, { headers });
        expect(missing.setHeader).toHaveBeenCalledWith(
          "Content-Type",
          "application/json; charset=utf-8",
        );
        expect(missing.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
        expect(JSON.parse(missing.getBody())).toEqual({ error: "Not found" });
      }

      const asset = await check("/a2a/v1/assets/app.js", 200);
      expect(asset.end).toHaveBeenCalledWith(Buffer.from("// synthetic asset\n"));

      const dashboard = await check("/", 200, { headers: { accept: "text/html" } });
      expect(dashboard.getBody()).toContain("spa fallback");

      startupState = {
        ok: false,
        status: "starting",
        uptimeMs: 11,
        pendingReason: "startup-sidecars",
      };
      pluginRuntimeReady = false;
      const retry = await check("/a2a/v1/agent-card", 503, { headers: { accept: "*/*" } });
      expect(retry.setHeader).toHaveBeenCalledWith("Retry-After", "1");
    },
  });
});
