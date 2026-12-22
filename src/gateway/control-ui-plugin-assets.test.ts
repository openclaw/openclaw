import fs from "node:fs";
import path from "node:path";
import { TLSSocket } from "node:tls";
import { Compile } from "typebox/compile";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import {
  PluginsControlUiCatalogSchema,
  PluginsControlUiStatusResultSchema,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginRecord } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import * as userProfileCatalog from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerPluginCompilerLifecycleTests } from "./control-ui-plugin-assets.compiler.suite.js";
import {
  handleControlUiPluginAssetRequest,
  listControlUiPluginCatalog,
  listControlUiPluginActivations,
  reportControlUiPluginActivation,
  reloadControlUiPluginCatalog,
} from "./control-ui-plugin-assets.js";
import { setControlUiPluginAuthCookie } from "./control-ui-plugin-auth-cookie.js";
import {
  listControlUiPluginTabAuthGrants,
  listControlUiPluginWidgetKinds,
} from "./control-ui-plugin-tabs.js";
import { resolveControlUiPluginAuthCookieGeneration } from "./http-auth-plugin-cookie.js";
import { setControlUiPluginAuthCookieForRequest } from "./http-auth-utils.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import {
  AUTH_NONE,
  AUTH_TOKEN,
  createRequest,
  createResponse,
  createTestGatewayServer,
  dispatchRequest,
  sendRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";
import { pluginsControlUiHandlers } from "./server-methods/plugins-control-ui.js";
import type { RespondFn } from "./server-methods/types.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams, makeGatewayClient } from "./server-request-context.test-support.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import { makeMockHttpResponse } from "./test-http-response.js";
import { withTempConfig } from "./test-temp-config.js";

const tempDirs = createTempDirTracker();
const firstSource = 'export default { id: "native-ui" };';
const immutableCache = "private, max-age=31536000, immutable";
type Response = ReturnType<typeof createResponse>;
type Server = Parameters<typeof sendRequest>[0];
type RequestOptions = Omit<Parameters<typeof sendRequest>[1], "path">;

function fetchAsset(server: Server, requestPath: string, options: RequestOptions = {}) {
  return sendRequest(server, { path: requestPath, ...options });
}

async function expectStatus(response: Response | Promise<Response>, statusCode: number) {
  expect((await response).res.statusCode).toBe(statusCode);
}

function cookies(response: Response) {
  return response.setHeader.mock.calls
    .filter(([name]) => name === "Set-Cookie")
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
}

function expectCookie(response: Response, assetPath: string, secure: boolean) {
  const issued = cookies(response);
  expect(issued).toHaveLength(1);
  expect(issued[0]).toContain(`Path=${assetPath};`);
  expect(issued[0]).toContain("HttpOnly;");
  expect(issued[0]).toContain("SameSite=Strict;");
  expect(String(issued[0]).includes("; Secure;")).toBe(secure);
  return String(issued[0]).split(";", 1)[0]!;
}

function expectBody(response: Response, source: string) {
  expect(response.res.statusCode).toBe(200);
  expect(response.end.mock.calls[0]?.[0]?.toString()).toBe(source);
}

function expectUncached(response: Response, statusCode: number, context?: string) {
  expect(response.res.statusCode, context).toBe(statusCode);
  expect(responseHeader(response, "cache-control"), context).toBe("no-store");
}

function publishOwner(
  fixture: ReturnType<typeof activateFixture>,
  records = [fixture.record, createPluginRecord({ id: "unrelated" })],
) {
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(...records);
  registry.controlUiDescriptors.push(...fixture.registry.controlUiDescriptors);
  setActivePluginRegistry(registry);
}

function expectCatalogFailure(
  catalog: Awaited<ReturnType<typeof listControlUiPluginCatalog>>,
  plugins: typeof catalog.plugins,
  message = "Build the plugin",
) {
  expect(catalog.plugins).toEqual(plugins);
  expect(catalog.diagnostics).toEqual([
    { pluginId: "native-ui", message: expect.stringContaining(message) },
  ]);
}

function assetServer(basePath = "", resolvedAuth = AUTH_TOKEN) {
  return createTestGatewayServer({
    resolvedAuth,
    overrides: { controlUiEnabled: true, controlUiBasePath: basePath },
  });
}

function withAssetServer(run: Parameters<typeof withGatewayServer>[0]["run"]) {
  return withGatewayServer({
    prefix: "native-ui-http-",
    resolvedAuth: AUTH_TOKEN,
    overrides: { controlUiEnabled: true, controlUiBasePath: "" },
    run,
  });
}

function withConfig(run: () => Promise<void>, cfg: unknown = {}) {
  return withTempConfig({ cfg, run });
}

function customPlugins(enabled: boolean) {
  return { gateway: { controlUi: { experimental: { customPlugins: enabled } } } };
}

function activation(revision: string, status: "activated" | "failed" = "activated") {
  return { pluginId: "native-ui", revision, status };
}

function responseHeader(response: ReturnType<typeof createResponse>, name: string) {
  return response.setHeader.mock.calls.findLast(([header]) => header.toLowerCase() === name)?.[1];
}

function activateFixture(origin: PluginRecord["origin"] = "bundled") {
  const rootDir = tempDirs.make("native-ui-");
  const directory = path.join(rootDir, "dist/control-ui");
  fs.mkdirSync(directory, { recursive: true });
  const write = (name: string, source: string) =>
    fs.writeFileSync(path.join(directory, name), source);
  const link = (source: string, target: string) =>
    fs.linkSync(path.join(rootDir, source), path.join(rootDir, target));
  const unlink = (name: string) => fs.unlinkSync(path.join(directory, name));
  write("index.js", firstSource);
  write("theme.css", "body { color: red; }");
  const registry = createEmptyPluginRegistry();
  const record = createPluginRecord({
    id: "native-ui",
    origin,
    rootDir,
    controlUi: { entry: "dist/control-ui/index.js", styles: ["dist/control-ui/theme.css"] },
    uiCapabilities: ["page", "widget"],
  });
  const manifest = (uiCapabilities: PluginRecord["uiCapabilities"], initial = false) =>
    fs.writeFileSync(
      path.join(rootDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: record.id,
        configSchema: { type: "object", ...(initial ? { additionalProperties: false } : {}) },
        controlUi: record.controlUi,
        uiCapabilities,
      }),
    );
  manifest(record.uiCapabilities, true);
  registry.plugins.push(record);
  registry.controlUiDescriptors.push({
    pluginId: record.id,
    source: record.source,
    descriptor: { id: "summary", surface: "widget", label: "Native summary" },
  });
  setActivePluginRegistry(registry);
  return { rootDir, directory, registry, record, write, link, unlink, manifest };
}

function cookieForGrant(
  overrides: {
    pluginId?: string;
    generation?: string;
    profileId?: string;
    callerScopes?: string[];
  } = {},
): string {
  const response = createResponse();
  const [grant] = listControlUiPluginTabAuthGrants(overrides.callerScopes ?? ["operator.read"]);
  if (!grant) {
    throw new Error("Expected scoped Control UI grant");
  }
  setControlUiPluginAuthCookie(
    response.res,
    [{ ...grant, pluginId: overrides.pluginId ?? grant.pluginId }],
    {
      profileId: overrides.profileId,
      generation:
        overrides.generation ??
        resolveControlUiPluginAuthCookieGeneration(
          resolveSharedGatewaySessionGeneration(AUTH_TOKEN),
          getRuntimeConfig(),
        ),
    },
  );
  const [cookie] = String(cookies(response)[0] ?? "").split(";", 1);
  if (!cookie) {
    throw new Error("Expected scoped Control UI cookie");
  }
  return cookie;
}

afterEach(() => {
  resetPluginRuntimeStateForTest();
  tempDirs.cleanup();
});

beforeAll(async () => {
  await import("./control-ui.js");
});

registerPluginCompilerLifecycleTests(activateFixture);

it("omits settings-only presentations from activation while keeping ordinary plugins", async () => {
  const fixture = activateFixture();
  expect((await listControlUiPluginCatalog()).plugins.map((plugin) => plugin.pluginId)).toEqual([
    "native-ui",
  ]);
  fixture.record.controlUi = {
    ...fixture.record.controlUi!,
    activation: "settings-only",
    settingsViews: [{ section: "memory", panel: "overview", settings: {} }],
  };
  expect((await listControlUiPluginCatalog()).plugins).toEqual([]);
  expect(listControlUiPluginActivations({})).toEqual([]);
});

it("keeps policy diagnostics above 64 without activating settings-only UIs", async () => {
  await withConfig(async () => {
    const fixture = activateFixture("workspace");
    const records = Array.from({ length: 65 }, (_, index) =>
      createPluginRecord({ ...fixture.record, id: `custom-ui-${index}` }),
    );
    const settings = records.map((record) =>
      createPluginRecord({
        ...record,
        id: `settings-${record.id}`,
        controlUi: { ...record.controlUi!, activation: "settings-only" },
      }),
    );
    publishOwner(fixture, [...records, ...settings]);
    const catalog = await listControlUiPluginCatalog();
    expect(catalog.plugins).toEqual([]);
    expect(catalog.diagnostics).toHaveLength(65);
    expect(catalog.diagnostics.map(({ pluginId, code }) => ({ pluginId, code }))).toEqual(
      records
        .map(({ id }) => ({ pluginId: id, code: "custom-plugin-ui-disabled" }))
        .toSorted((left, right) => left.pluginId.localeCompare(right.pluginId)),
    );
    expect(Compile(PluginsControlUiCatalogSchema).Check(catalog)).toBe(true);
    expect(listControlUiPluginActivations({})).toEqual([]);
  }, customPlugins(false));
});

it.each([
  { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat" },
  { id: GATEWAY_CLIENT_IDS.MACOS_APP, mode: "ui" },
  { id: GATEWAY_CLIENT_IDS.LINUX_APP, mode: "ui" },
  { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui" },
  { id: GATEWAY_CLIENT_IDS.ANDROID_APP, mode: "ui" },
] as const)(
  "records current receipts only from a live $id/$mode connection",
  async ({ id, mode }) => {
    const fixture = activateFixture();
    const count = id === GATEWAY_CLIENT_IDS.CONTROL_UI ? 65 : 1;
    publishOwner(
      fixture,
      Array.from({ length: count }, (_, index) =>
        createPluginRecord({ ...fixture.record, id: `native-ui-${index}` }),
      ),
    );
    const catalog = await listControlUiPluginCatalog();
    expect(catalog.plugins).toHaveLength(count);
    expect(new Set(catalog.plugins.map((plugin) => plugin.pluginId)).size).toBe(count);
    expect(Compile(PluginsControlUiCatalogSchema).Check(catalog)).toBe(true);
    const reports = catalog.plugins.map(({ pluginId, revision }) => ({
      pluginId,
      revision,
      status: "activated" as const,
    }));
    const report = reports[0]!;
    const client = makeGatewayClient({
      connId: "activation-browser",
      clientId: id,
      mode,
    });
    let connected = false;
    let liveClient = client;
    const context = createGatewayRequestContext(makeContextParams());
    context.getClientConnIds = (filter) =>
      new Set(connected && (!filter || filter(liveClient)) ? [liveClient.connId!] : []);
    const call = async (method: string, params: Record<string, unknown>) => {
      const respond = vi.fn<RespondFn>();
      await pluginsControlUiHandlers[method]!({
        req: { type: "req", id: "activation-report", method, params },
        params,
        client,
        context,
        respond,
        isWebchatConnect: () => true,
      });
      return respond.mock.calls[0]!;
    };
    expect((await call("plugins.controlUi.report", { reports }))[0]).toBe(false);
    connected = true;
    liveClient = { ...client };
    expect((await call("plugins.controlUi.report", { reports }))[0]).toBe(false);
    liveClient = client;
    client.connect.client.id = GATEWAY_CLIENT_IDS.CLI;
    expect((await call("plugins.controlUi.report", { reports }))[0]).toBe(false);
    expect(listControlUiPluginActivations(client)).toEqual([]);
    client.connect.client.id = id;
    if (id !== GATEWAY_CLIENT_IDS.CONTROL_UI) {
      client.connect.client.mode = "node";
      expect((await call("plugins.controlUi.report", { reports }))[0]).toBe(false);
      expect((await call("plugins.controlUi.status", {}))[1]).toEqual({ clients: [] });
      client.connect.client.mode = mode;
    }
    const [ok, , error] = await call("plugins.controlUi.report", {
      reports: [{ ...report, pluginId: "retired-ui" }, ...reports],
    });
    expect(ok).toBe(false);
    expect(error).toMatchObject({
      code: "INVALID_REQUEST",
      details: { rejectedPluginIds: ["retired-ui"] },
    });
    const status = (await call("plugins.controlUi.status", {}))[1];
    expect(status).toEqual({ clients: [{ connId: client.connId, activations: reports }] });
    expect(Compile(PluginsControlUiStatusResultSchema).Check(status)).toBe(true);
    expect(listControlUiPluginActivations(client)).toEqual(reports);
    expect((await call("plugins.controlUi.report", { reports }))[0]).toBe(true);
  },
);

it("serves enabled user-installed native UI without an experimental opt-in", async () => {
  await withConfig(async () => {
    const fixture = activateFixture("workspace");
    const catalog = await listControlUiPluginCatalog();
    expect(catalog.plugins).toEqual([expect.objectContaining({ pluginId: fixture.record.id })]);
    expect(catalog.diagnostics).toEqual([]);

    const entry = catalog.plugins[0]!;
    const cookie = cookieForGrant();
    const server = assetServer();
    expectBody(await fetchAsset(server, entry.entryUrl, { headers: { cookie } }), firstSource);

    fixture.record.enabled = false;
    expect((await listControlUiPluginCatalog()).plugins).toEqual([]);
    expect(listControlUiPluginTabAuthGrants(["operator.read"])).toEqual([]);
    await expectStatus(fetchAsset(server, entry.entryUrl, { headers: { cookie } }), 404);
  });
});

it("hot-applies the native UI opt-out without replacing the backend plugin", async () => {
  await withConfig(async () => {
    const fixture = activateFixture("workspace");
    fixture.record.trustedOfficialInstall = true;
    const catalog = await listControlUiPluginCatalog();
    expect(catalog.plugins).toEqual([]);
    expect(catalog.diagnostics).toEqual([
      {
        pluginId: fixture.record.id,
        code: "custom-plugin-ui-disabled",
        message: expect.stringContaining("Gateway configuration"),
      },
    ]);
    expect(listControlUiPluginTabAuthGrants(["operator.read"])).toEqual([]);

    setRuntimeConfigSnapshot(customPlugins(true));
    const entry = (await listControlUiPluginCatalog()).plugins[0]!;
    const matchingPlugin = expect.objectContaining({ pluginId: entry.pluginId });
    expect(listControlUiPluginWidgetKinds(["operator.read"])).toContainEqual(matchingPlugin);
    const browser = {};
    const report = activation(entry.revision);
    expect(reportControlUiPluginActivation(browser, report)).toBe(true);
    const cookie = cookieForGrant();
    const server = assetServer();
    await expectStatus(fetchAsset(server, entry.entryUrl, { headers: { cookie } }), 200);

    setRuntimeConfigSnapshot(customPlugins(false));

    expect(listControlUiPluginTabAuthGrants(["operator.read"])).toEqual([]);
    expect(listControlUiPluginWidgetKinds(["operator.read"])).not.toContainEqual(matchingPlugin);
    expect(reportControlUiPluginActivation(browser, report)).toBe(false);
    expect(listControlUiPluginActivations(browser)).toEqual([]);
    const credentials: Record<string, string>[] = [
      { cookie },
      { authorization: "Bearer test-token" },
    ];
    for (const headers of credentials) {
      for (const asset of [entry.entryUrl, ...entry.styles]) {
        await expectStatus(fetchAsset(server, asset, { headers }), 404);
      }
    }
    expect((await listControlUiPluginCatalog()).plugins).toEqual([]);

    setRuntimeConfigSnapshot({});
    expect((await listControlUiPluginCatalog()).plugins).toEqual([entry]);
    expect(listControlUiPluginTabAuthGrants(["operator.read"])).toContainEqual(matchingPlugin);
    expect(listControlUiPluginWidgetKinds(["operator.read"])).toContainEqual(matchingPlugin);
    expect(listControlUiPluginActivations(browser)).toEqual([]);
    expect(reportControlUiPluginActivation(browser, report)).toBe(true);
    expect(listControlUiPluginActivations(browser)).toEqual([report]);
    for (const asset of [entry.entryUrl, ...entry.styles]) {
      await expectStatus(fetchAsset(server, asset, { headers: { cookie } }), 200);
    }
  }, customPlugins(false));
});

it.each([
  { auth: AUTH_NONE, basePath: "" },
  { auth: AUTH_TOKEN, basePath: "/openclaw" },
])(
  "reports and enforces native asset authentication for $auth.mode Gateways at '$basePath'",
  async ({ auth, basePath }) => {
    const requiresAuth = auth.mode !== "none";
    await withConfig(
      async () => {
        activateFixture();
        const entry = (await listControlUiPluginCatalog()).plugins[0]!;
        const assetPath = `${basePath}/__openclaw__/plugins/control-ui/native-ui/`;
        expect(entry.entryUrl).toBe(`${assetPath}${entry.revision}/index.js`);
        expect(entry.styles).toEqual([`${assetPath}${entry.revision}/theme.css`]);
        const server = assetServer(basePath, auth);
        const bootstrap = await fetchAsset(
          server,
          `${basePath}/control-ui-config.json`,
          requiresAuth ? { authorization: "Bearer test-token" } : {},
        );
        expect(bootstrap.res.statusCode).toBe(200);
        expect(JSON.parse(bootstrap.getBody())).toMatchObject({
          pluginControlUiModules: [entry],
          basePath,
          pluginAssetsRequireAuth: requiresAuth,
          pluginFrameGrants: requiresAuth
            ? [{ pluginId: "native-ui", path: assetPath, match: "prefix" }]
            : [],
        });
        const cookie = requiresAuth ? expectCookie(bootstrap, assetPath, false) : "";
        if (!requiresAuth) {
          expect(cookies(bootstrap)).toEqual([]);
        }
        for (const { assetUrl, source } of [
          { assetUrl: entry.entryUrl, source: firstSource },
          { assetUrl: entry.styles[0]!, source: "body { color: red; }" },
        ]) {
          await expectStatus(fetchAsset(server, assetUrl), requiresAuth ? 401 : 200);
          const asset = await fetchAsset(server, assetUrl, { headers: { cookie } });
          expect(responseHeader(asset, "cache-control")).toBe(immutableCache);
          expect(String(responseHeader(asset, "vary")).toLowerCase().split(/,\s*/)).not.toContain(
            "cookie",
          );
          expectBody(asset, source);
          if (basePath) {
            await expectStatus(
              fetchAsset(server, assetUrl.slice(basePath.length), { headers: { cookie } }),
              404,
            );
          }
        }
      },
      { gateway: { controlUi: { basePath } } },
    );
  },
);

it("limits native asset HTTP cookies to direct loopback origins", async () => {
  await withConfig(
    async () => {
      activateFixture();
      const server = assetServer("/openclaw");
      const cases = [
        { host: "127.0.0.1:18789", remoteAddress: "127.0.0.1", secure: false },
        { host: "[::1]:18789", remoteAddress: "::1", secure: false },
        { host: "localhost:18789", remoteAddress: "127.0.0.1", tls: true, secure: true },
        { host: "localhost:18789", remoteAddress: "192.0.2.1", secure: true },
        { host: "gateway.example:18789", remoteAddress: "127.0.0.1", secure: true },
        {
          host: "localhost:18789",
          remoteAddress: "127.0.0.1",
          headers: {
            "x-forwarded-for": "192.0.2.2",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "gateway.example",
          },
          secure: true,
        },
      ];
      for (const scenario of cases) {
        const request = createRequest({
          path: "/openclaw/control-ui-config.json",
          authorization: "Bearer test-token",
          ...scenario,
        });
        const tlsSocket =
          "tls" in scenario && scenario.tls ? new TLSSocket(request.socket) : undefined;
        if (tlsSocket) {
          Object.defineProperty(tlsSocket, "remoteAddress", { value: scenario.remoteAddress });
          request.socket = tlsSocket;
        }
        try {
          const response = createResponse();
          await dispatchRequest(server, request, response.res);
          expect(response.res.statusCode, JSON.stringify(scenario)).toBe(200);
          expectCookie(
            response,
            "/openclaw/__openclaw__/plugins/control-ui/native-ui/",
            scenario.secure,
          );
        } finally {
          tlsSocket?.destroy();
          request.destroy();
        }
      }
    },
    { gateway: { controlUi: { basePath: "/openclaw" }, trustedProxies: ["127.0.0.1", "::1"] } },
  );
});

it("keeps native asset cookies Secure for each independently present forwarded header", async () => {
  await withConfig(
    async () => {
      activateFixture();
      for (const header of [
        "forwarded",
        "x-real-ip",
        "x-forwarded-for",
        "x-forwarded-proto",
        "x-forwarded-host",
        "x-forwarded-prefix",
      ]) {
        for (const headerValue of ["present", ""]) {
          const request = createRequest({
            path: "/openclaw/control-ui-config.json",
            host: "localhost:18789",
            remoteAddress: "127.0.0.1",
            headers: { [header]: headerValue },
          });
          try {
            const response = createResponse();
            setControlUiPluginAuthCookieForRequest(
              request,
              response.res,
              resolveSharedGatewaySessionGeneration(AUTH_TOKEN),
              getRuntimeConfig(),
              ["operator.read"],
            );
            expect(cookies(response), `${header}=${headerValue}`).toEqual([
              expect.stringContaining("; Secure; SameSite=Strict;"),
            ]);
          } finally {
            request.destroy();
          }
        }
      }
    },
    { gateway: { controlUi: { basePath: "/openclaw" } } },
  );
});

it("keeps iframe grants Secure when native HTTP grants are allowed", () => {
  const basePath = "/openclaw";
  const response = createResponse();
  const nativePath = `${basePath}/__openclaw__/plugins/control-ui/native-ui/`;
  const framePath = `${basePath}/plugin-frame/`;
  const request = createRequest({
    path: `${basePath}/control-ui-config.json`,
    host: "localhost:18789",
    remoteAddress: "127.0.0.1",
  });
  try {
    setControlUiPluginAuthCookie(
      response.res,
      [
        { pluginId: "native-ui", path: nativePath, match: "prefix", scopes: ["operator.read"] },
        { pluginId: "native-ui", path: framePath, match: "prefix", scopes: ["operator.read"] },
      ],
      {
        generation: resolveSharedGatewaySessionGeneration(AUTH_TOKEN),
        basePath,
        request,
      },
    );
    expect(cookies(response)).toEqual([
      expect.stringContaining(`Path=${nativePath}; HttpOnly; SameSite=Strict;`),
      expect.stringContaining(`Path=${framePath}; HttpOnly; Secure; SameSite=None;`),
    ]);
  } finally {
    request.destroy();
  }
});

it("advertises only admitted static dependencies, including re-exports and cycles", async () => {
  const fixture = activateFixture();
  fs.mkdirSync(path.join(fixture.directory, "chunks"));
  for (const [name, source] of Object.entries({
    "index.js": `
      import './chunks/first.js';
      export { value } from './chunks/second.mjs';
      import('./lazy.js');
      import './missing.js';
      import '../outside.js';
      import 'bare-package';
      import 'https://example.test/remote.js';
      import './theme.css' with { type: 'css' };
      const text = "import './decoy.js'";
    `,
    "chunks/first.js": "export * from './second.mjs'; import '../index.js';",
    "chunks/second.mjs": "export { value } from '../shared.js';",
    "shared.js": "export const value = 1;",
    "lazy.js": "import './decoy.js';",
    "decoy.js": "export const decoy = true;",
  })) {
    fixture.write(name, source);
  }
  const catalog = await listControlUiPluginCatalog();
  expect(catalog.diagnostics).toEqual([]);
  const entry = catalog.plugins[0]!;
  const prefix = entry.entryUrl.slice(0, -"index.js".length);
  expect(entry.imports).toEqual([
    `${prefix}chunks/first.js`,
    `${prefix}chunks/second.mjs`,
    `${prefix}shared.js`,
  ]);
});

it("serves hardlinked bundled assets, reloads a hardlinked manifest, and preserves working revisions", async () => {
  const fixture = activateFixture();
  fixture.link("dist/control-ui/index.js", "linked-entry.js");
  const firstChunk = "export const value = 'first';";
  fixture.write("lazy.js", firstChunk);
  const first = await listControlUiPluginCatalog();
  expect(first.diagnostics).toEqual([]);
  const entry = first.plugins[0]!;
  expect(entry.uiCapabilities).toEqual(["page", "widget"]);
  const browser = {};
  expect(reportControlUiPluginActivation(browser, activation(entry.revision))).toBe(true);
  await withAssetServer(async (server) => {
    const cookie = cookieForGrant();
    const read = (url: string, method = "GET") =>
      fetchAsset(server, url, { method, headers: { cookie } });
    const original = await read(entry.entryUrl);
    expectBody(original, firstSource);
    expect(original.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/javascript; charset=utf-8",
    );
    await expectStatus(read(entry.styles[0]!), 200);
    const head = await read(entry.entryUrl, "HEAD");
    expect(head.res.statusCode).toBe(200);
    expect(head.getBody()).toBe("");
    expect(responseHeader(head, "cache-control")).toBe(immutableCache);
    expectUncached(await read(entry.entryUrl, "POST"), 405);

    const nextSource = 'export default { id: "native-ui", version: 2 };';
    fixture.write("index.js", nextSource);
    expect(await listControlUiPluginCatalog()).toEqual(first);
    expectBody(await read(entry.entryUrl), firstSource);
    fixture.link("openclaw.plugin.json", "linked-manifest.json");
    const next = await reloadControlUiPluginCatalog("native-ui");
    expect(next.plugins[0]!.revision).not.toBe(entry.revision);
    expectBody(await read(next.plugins[0]!.entryUrl), nextSource);
    expectBody(await read(entry.entryUrl), firstSource);

    expect(
      reportControlUiPluginActivation(browser, activation(next.plugins[0]!.revision, "failed")),
    ).toBe(true);
    fixture.write("lazy.js", "export const value = 'third';");
    const third = await reloadControlUiPluginCatalog("native-ui");
    expect(third.diagnostics).toEqual([]);
    expect(third.plugins[0]!.revision).not.toBe(next.plugins[0]!.revision);
    expect(
      reportControlUiPluginActivation(browser, activation(third.plugins[0]!.revision, "failed")),
    ).toBe(true);
    const retainedChunk = await read(entry.entryUrl.replace(/index\.js$/u, "lazy.js"));
    expect(responseHeader(retainedChunk, "cache-control")).toBe(immutableCache);
    expectBody(retainedChunk, firstChunk);
    expectBody(await read(entry.entryUrl), firstSource);

    fixture.unlink("index.js");
    const failed = await reloadControlUiPluginCatalog("native-ui");
    expectCatalogFailure(failed, third.plugins);
    await expectStatus(read(next.plugins[0]!.entryUrl), 200);
    fixture.record.enabled = false;
    await expectStatus(read(next.plugins[0]!.entryUrl), 404);
  });
});

it("serves profile-bound cookie assets with a replaced profile catalog", async () => {
  await withOpenClawTestState({ prefix: "native-ui-profile-cookie-" }, async () => {
    activateFixture();
    const entry = (await listControlUiPluginCatalog()).plugins[0]!;
    const profile = ensureProfileForEmail("reader@example.test");
    const previous = await userProfileCatalog.prepareUserProfileCatalog();
    try {
      const databasePath = resolveOpenClawStateSqlitePath();
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
      fs.renameSync(databasePath, `${databasePath}.previous`);
      fs.copyFileSync(`${databasePath}.previous`, databasePath);
      await withAssetServer(async (server) => {
        const response = await fetchAsset(server, entry.entryUrl, {
          headers: { cookie: cookieForGrant({ profileId: profile.id }) },
        });
        expectBody(response, firstSource);
      });
    } finally {
      previous.release();
    }
  });
});

it("refuses asset disclosure after response closure during profile preparation", async () => {
  await withOpenClawTestState({ prefix: "native-ui-profile-authority-" }, async () => {
    await withConfig(async () => {
      activateFixture();
      const entry = (await listControlUiPluginCatalog()).plugins[0]!;
      const profile = ensureProfileForEmail("reader@example.test");
      const prepared = createDeferred();
      const resume = createDeferred();
      const prepare = userProfileCatalog.prepareUserProfileCatalog;
      const preparation = vi
        .spyOn(userProfileCatalog, "prepareUserProfileCatalog")
        .mockImplementationOnce(async () => {
          const catalog = await prepare();
          prepared.resolve();
          await resume.promise;
          return catalog;
        });
      const currentAuth = AUTH_TOKEN;
      const request = createRequest({
        path: entry.entryUrl,
        headers: { cookie: cookieForGrant({ profileId: profile.id }) },
      });
      const response = makeMockHttpResponse();
      const operation = handleControlUiPluginAssetRequest(request, response.res, {
        auth: currentAuth,
        getResolvedAuth: () => currentAuth,
        basePath: "",
      });
      try {
        await awaitGateBeforeSettlement(
          prepared.promise,
          operation,
          "asset request completed before profile preparation",
        );
        response.res.destroy();
        resume.resolve();
        expect(await operation).toBe(true);
        expect(response.end).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        try {
          await operation;
        } finally {
          preparation.mockRestore();
          response.res.destroy();
          request.destroy();
        }
      }
    });
  });
});

it("retains advertised revisions and receipts only for the exact backend owner", async () => {
  const fixture = activateFixture();
  const firstChunk = "export const value = 'first';";
  fixture.write("lazy.js", firstChunk);
  const first = (await listControlUiPluginCatalog()).plugins[0]!;
  fixture.write("index.js", "export default { version: 2 };");
  fixture.write("lazy.js", "export const value = 'second';");
  const second = await reloadControlUiPluginCatalog("native-ui");
  const browser = {};
  const report = activation(second.plugins[0]!.revision);
  expect(reportControlUiPluginActivation(browser, report)).toBe(true);
  publishOwner(fixture);

  await withAssetServer(async (server) => {
    const cookie = cookieForGrant();
    const oldChunk = first.entryUrl.replace(/index\.js$/u, "lazy.js");
    const read = () => fetchAsset(server, oldChunk, { headers: { cookie } });
    const response = await read();
    expectBody(response, firstChunk);
    const unactivated = createEmptyPluginRegistry();
    unactivated.plugins.push(fixture.record);
    for (const registry of [unactivated, fixture.registry]) {
      await withPluginRuntimeRegistryScope(registry, async () => {
        await expectStatus(read(), 404);
        expect(reportControlUiPluginActivation(browser, report)).toBe(false);
        expect(listControlUiPluginActivations(browser)).toEqual([]);
      });
    }
    fixture.unlink("index.js");
    expect(await listControlUiPluginCatalog()).toEqual(second);
    expect(listControlUiPluginActivations(browser)).toEqual([report]);
    expect(reportControlUiPluginActivation(browser, report)).toBe(true);

    publishOwner(fixture, [createPluginRecord({ ...fixture.record })]);
    await expectStatus(read(), 404);
    expect(listControlUiPluginActivations(browser)).toEqual([]);
    expect(reportControlUiPluginActivation(browser, report)).toBe(false);
    const replacementCatalog = await listControlUiPluginCatalog();
    expectCatalogFailure(replacementCatalog, []);
    await expectStatus(read(), 404);
  });
});

it("runs queued reloads after an earlier reload rejects", async () => {
  const fixture = activateFixture();
  const first = await listControlUiPluginCatalog();
  fixture.write("index.js", 'export default { id: "native-ui", version: 2 };');

  const rejected = reloadControlUiPluginCatalog("missing-plugin");
  const reloading = reloadControlUiPluginCatalog("native-ui");
  const reading = listControlUiPluginCatalog();
  const [second, listed] = await Promise.all([
    reloading,
    reading,
    expect(rejected).rejects.toThrow("No active Control UI entrypoint for this plugin"),
  ]);

  expect(second.diagnostics).toEqual([]);
  expect(second.plugins[0]!.revision).not.toBe(first.plugins[0]!.revision);
  expect(listed).toEqual(second);
  expect(await listControlUiPluginCatalog()).toEqual(second);
});

it("refuses reloads past 64 MiB without evicting advertised assets", async () => {
  const maxChanges = 16;
  const sourceBytes = 4 * 1024 * 1024;
  const fixture = activateFixture();
  const first = await listControlUiPluginCatalog();
  const entry = first.plugins[0]!;
  let current = first;
  let refused = false;
  for (let version = 1; version <= maxChanges; version++) {
    if (version === Math.floor(maxChanges / 2)) {
      publishOwner(fixture);
    }
    const source = `export default { version: ${version} };`.padEnd(sourceBytes);
    fixture.write("index.js", source);
    const next = await reloadControlUiPluginCatalog("native-ui");
    if (next.diagnostics.length) {
      expectCatalogFailure(next, current.plugins, "Reload this plugin's backend");
      refused = true;
      break;
    }
    current = next;
  }
  expect(refused).toBe(true);
  await withAssetServer(async (server) => {
    const original = await fetchAsset(server, entry.entryUrl, {
      headers: { cookie: cookieForGrant() },
    });
    expectBody(original, firstSource);
  });
  fixture.write("index.js", firstSource);
  expect((await reloadControlUiPluginCatalog("native-ui")).plugins).toEqual(first.plugins);
});

it("requires owner-bound read grants and never serves source files, maps, or escaped paths", async () => {
  const fixture = activateFixture();
  fixture.write("source.ts", "private source");
  fixture.write("index.js.map", "private sourcemap");
  fixture.write(".secret.js", "private hidden file");
  const entry = (await listControlUiPluginCatalog()).plugins[0]!;
  const prefix = entry.entryUrl.slice(0, -"index.js".length);
  expect(listControlUiPluginTabAuthGrants(["operator.approvals"])).toEqual([]);
  expect(authorizeOperatorScopesForMethod("plugins.controlUi.list", ["operator.read"])).toEqual({
    allowed: true,
  });
  expect(authorizeOperatorScopesForMethod("plugins.controlUi.reload", ["operator.write"])).toEqual({
    allowed: false,
    missingScope: "operator.admin",
  });
  await withAssetServer(async (server) => {
    const cookie = cookieForGrant();
    const unauthorizedHeaders: Record<string, string>[] = [
      {},
      { cookie: cookieForGrant({ pluginId: "another-owner" }) },
      { cookie: cookieForGrant({ generation: "stale-generation" }) },
    ];
    const read = (url: string) => fetchAsset(server, url, { headers: { cookie } });
    for (const headers of unauthorizedHeaders) {
      expectUncached(await fetchAsset(server, entry.entryUrl, { headers }), 401);
    }
    await expectStatus(
      fetchAsset(server, entry.entryUrl, { authorization: "Bearer test-token" }),
      200,
    );
    for (const invalidRevision of ["latest", "", "0".repeat(64)]) {
      expectUncached(await read(entry.entryUrl.replace(entry.revision, invalidRevision)), 404);
    }
    for (const suffix of [
      "source.ts",
      "index.js.map",
      ".secret.js",
      "%2e%2e%2fserver.js",
      "%252e%252e/server.js",
      "missing.js",
    ]) {
      expectUncached(await read(prefix + suffix), 404, suffix);
    }
  });
});

it("serves the catalog and assets to session-only callers without general reads", async () => {
  activateFixture();
  const entry = (await listControlUiPluginCatalog()).plugins[0]!;
  const sessionOnly = ["operator.sessions.write"];
  expect(authorizeOperatorScopesForMethod("plugins.controlUi.list", sessionOnly)).toMatchObject({
    allowed: true,
  });
  expect(authorizeOperatorScopesForMethod("plugins.controlUi.report", sessionOnly)).toMatchObject({
    allowed: true,
  });
  expect(authorizeOperatorScopesForMethod("config.get", sessionOnly)).toEqual({
    allowed: false,
    missingScope: "operator.read",
  });
  for (const scopes of [[], ["operator.approvals"]]) {
    expect(authorizeOperatorScopesForMethod("plugins.controlUi.list", scopes)).toMatchObject({
      allowed: false,
    });
    expect(listControlUiPluginTabAuthGrants(scopes)).toEqual([]);
  }
  expect(listControlUiPluginTabAuthGrants(sessionOnly)).toEqual([
    expect.objectContaining({ pluginId: "native-ui", scopes: ["operator.sessions.read"] }),
  ]);
  await withAssetServer(async (server) => {
    const cookie = cookieForGrant({ callerScopes: sessionOnly });
    expectBody(await fetchAsset(server, entry.entryUrl, { headers: { cookie } }), firstSource);
  });
});

it.each(["symlink", "hardlink"] as const)(
  "rejects %s browser files outside the allowed owner",
  async (kind) => {
    await withConfig(async () => {
      const fixture = activateFixture(kind === "symlink" ? "bundled" : "workspace");
      if (kind === "hardlink") {
        setRuntimeConfigSnapshot(customPlugins(true));
      }
      const privatePath = path.join(fixture.rootDir, "private.js");
      fs.writeFileSync(privatePath, "private source");
      const entry = path.join(fixture.directory, "index.js");
      fs.unlinkSync(entry);
      (kind === "symlink" ? fs.symlinkSync : fs.linkSync)(privatePath, entry);
      const catalog = await listControlUiPluginCatalog();
      expect(catalog.plugins).toEqual([]);
      expect(catalog.diagnostics).toEqual([{ pluginId: "native-ui", message: expect.any(String) }]);
    });
  },
);

it("rejects a hardlinked workspace manifest on reload and retains the working build", async () => {
  await withConfig(async () => {
    const fixture = activateFixture("workspace");
    const first = await listControlUiPluginCatalog();
    expect(first.plugins).toHaveLength(1);
    fixture.link("openclaw.plugin.json", "linked-manifest.json");
    const reloaded = await reloadControlUiPluginCatalog("native-ui");
    expectCatalogFailure(reloaded, first.plugins);
  }, customPlugins(true));
});

it("refreshes UI declarations and retires receipts when browser bytes stay unchanged", async () => {
  const fixture = activateFixture();
  const first = await listControlUiPluginCatalog();
  const browser = {};
  const report = activation(first.plugins[0]!.revision);
  expect(reportControlUiPluginActivation(browser, report)).toBe(true);
  fixture.manifest([]);
  expect(await listControlUiPluginCatalog()).toEqual(first);
  const next = await reloadControlUiPluginCatalog(fixture.record.id);
  expect(next.plugins[0]!.uiCapabilities).toEqual([]);
  expect(next.plugins[0]!.revision).not.toBe(first.plugins[0]!.revision);
  expect(listControlUiPluginActivations(browser)).toEqual([]);
  expect(reportControlUiPluginActivation(browser, report)).toBe(false);
  fixture.manifest(undefined);
  const undeclared = await reloadControlUiPluginCatalog(fixture.record.id);
  expect(undeclared.plugins[0]).not.toHaveProperty("uiCapabilities");
  expect(undeclared.plugins[0]!.revision).not.toBe(next.plugins[0]!.revision);
});

it("snapshots plugin-relative panel SVGs and falls back without disabling browser modules", async () => {
  const fixture = activateFixture();
  fixture.record.controlUi!.panelIcon = "panel.svg";
  const iconPath = path.join(fixture.rootDir, "panel.svg");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M3 4h18v16H3z" fill="none" stroke="currentColor"/></svg>';
  fs.writeFileSync(iconPath, svg);
  const first = await listControlUiPluginCatalog();
  expect(first.plugins[0]?.panelIcon).toBe("data:image/svg+xml," + encodeURIComponent(svg));
  fs.writeFileSync(iconPath, svg.replace("M3 4", "M5 4"));
  expect(await listControlUiPluginCatalog()).toEqual(first);
  const next = await reloadControlUiPluginCatalog(fixture.record.id);
  expect(next.plugins[0]?.revision).not.toBe(first.plugins[0]?.revision);
  for (const source of ["<svg><script>alert(1)</script></svg>", "<html/>", "x".repeat(16385)]) {
    fs.writeFileSync(iconPath, source);
    const catalog = await reloadControlUiPluginCatalog(fixture.record.id);
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]).not.toHaveProperty("panelIcon");
  }
  fs.unlinkSync(iconPath);
  expect((await reloadControlUiPluginCatalog(fixture.record.id)).plugins[0]).not.toHaveProperty(
    "panelIcon",
  );
  const outside = path.join(tempDirs.make("panel-icon-outside-"), "valid.svg");
  fs.writeFileSync(outside, svg);
  fs.symlinkSync(outside, iconPath);
  expect((await reloadControlUiPluginCatalog(fixture.record.id)).plugins[0]).not.toHaveProperty(
    "panelIcon",
  );
});

it("snapshots navigation SVGs separately from panel artwork", async () => {
  const fixture = activateFixture();
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z" fill="currentColor"/></svg>';
  fixture.record.controlUi!.navigationIcon = "nav.svg";
  fs.writeFileSync(path.join(fixture.rootDir, "nav.svg"), svg);
  const declared = await listControlUiPluginCatalog();
  expect(declared.plugins[0]?.navigationIcon).toBe("data:image/svg+xml," + encodeURIComponent(svg));
  expect(declared.plugins[0]).not.toHaveProperty("panelIcon");
  fs.writeFileSync(path.join(fixture.rootDir, "nav.svg"), svg.replace("M4 4", "M6 4"));
  const changed = await reloadControlUiPluginCatalog(fixture.record.id);
  expect(changed.plugins[0]?.revision).not.toBe(declared.plugins[0]?.revision);
  fs.writeFileSync(path.join(fixture.rootDir, "nav.svg"), "<svg><script>alert(1)</script></svg>");
  const rejected = await reloadControlUiPluginCatalog(fixture.record.id);
  expect(rejected.plugins).toHaveLength(1);
  expect(rejected.plugins[0]).not.toHaveProperty("navigationIcon");
});

it("keeps native plugin assets and grants on the requesting dashboard mount", async () => {
  await withConfig(
    async () => {
      const fixture = activateFixture();
      fixture.write("index.js", 'import "./child.js";');
      fixture.write("child.js", firstSource);
      const [local] = (await listControlUiPluginCatalog()).plugins;
      const prefix = "/__openclaw__/plugins/control-ui/native-ui/";
      expect(local?.entryUrl).toBe(`/console${prefix}${local?.revision}/index.js`);
      const principal = {
        kind: "owner",
        peerKey: "test-peer",
        authority: { v: 2, clawId: "studio", generation: "current", grantId: "test" },
      } as const;
      const server = createTestGatewayServer({
        resolvedAuth: AUTH_TOKEN,
        overrides: {
          controlUiEnabled: true,
          controlUiBasePath: "/console",
          ingressTransport: {
            kind: "openclaw-id-tunnel",
            clientIp: "192.0.2.1",
            peerKey: principal.peerKey,
            resolveChannel: () => principal,
          },
        },
      });
      const bootstrap = await fetchAsset(server, "/control-ui-config.json");
      expect(bootstrap.res.statusCode).toBe(200);
      const entry = {
        ...local,
        entryUrl: `${prefix}${local?.revision}/index.js`,
        styles: [`${prefix}${local?.revision}/theme.css`],
        imports: [`${prefix}${local?.revision}/child.js`],
      };
      expect(JSON.parse(bootstrap.getBody())).toMatchObject({
        basePath: "",
        pluginControlUiModules: [entry],
        pluginFrameGrants: [{ pluginId: "native-ui", path: prefix, match: "prefix" }],
      });
      expect(cookies(bootstrap)).toEqual([]);
      expectBody(await fetchAsset(server, entry.entryUrl), 'import "./child.js";');
      const client = {
        ...makeGatewayClient({
          connId: "tunnel",
          clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
          mode: "webchat",
        }),
        internal: { openclawIdPrincipal: principal },
      };
      for (const method of ["plugins.controlUi.list", "plugins.controlUi.reload"]) {
        const respond = vi.fn<RespondFn>();
        await pluginsControlUiHandlers[method]!({
          req: { type: "req", id: "native", method, params: {} },
          params: {},
          client,
          context: createGatewayRequestContext(makeContextParams()),
          respond,
          isWebchatConnect: () => true,
        });
        expect(respond.mock.calls[0]?.[1]).toMatchObject({ plugins: [entry] });
      }
      expect((await listControlUiPluginCatalog()).plugins).toEqual([local]);
    },
    { gateway: { controlUi: { basePath: "/console" } } },
  );
});
