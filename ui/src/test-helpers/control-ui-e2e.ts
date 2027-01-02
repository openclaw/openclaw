import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright";
import type { InlineConfig, Plugin, PreviewServer, ViteDevServer } from "vite";
import type { MigrationsMemoryPlanResult } from "../../../packages/gateway-protocol/src/schema/migrations.ts";
import type { SessionsProcessesListResult } from "../../../packages/gateway-protocol/src/schema/session-processes.ts";
import type { SessionsDiffResult } from "../../../packages/gateway-protocol/src/schema/sessions.ts";
import { PROTOCOL_VERSION } from "../../../packages/gateway-protocol/src/version.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-contract.js";
import { normalizeControlUiBuildInfo } from "../build-info-normalizers.ts";
import type { ControlUiBuildInfo } from "../build-info.ts";
import { createControlUiAttachmentFacts } from "./control-ui-attachment-fixtures.ts";
import { buildControlUiMockBootstrapConfig } from "./control-ui-bootstrap-fixture.ts";
import {
  createControlUiE2eBuildPublication,
  controlUiE2eBuildPlugins,
  type ControlUiE2eBuildOptions,
} from "./control-ui-e2e-build-publication.ts";
import type {
  ControlUiMockGateway,
  ControlUiMockGatewayInstallOptions,
  ControlUiMockRequestHandler,
  MockGatewayControls,
  MockGatewayRequest,
  MockGatewayWindow,
} from "./control-ui-e2e-contract.ts";
import { createMockGatewayControls, installMockGatewayScript } from "./control-ui-e2e-controls.ts";
import {
  installControlUiE2ePageDiagnosticRing,
  installControlUiE2eUnhandledRejectionRing,
} from "./control-ui-e2e-diagnostics.ts";
import { resolveAvailableLoopbackPort } from "./control-ui-e2e-port.ts";
import {
  installControlUiRosterNavigationWait,
  controlUiE2eWaitTimeoutMs,
  extendControlUiE2eWaitTimeoutForSourceServer,
} from "./control-ui-e2e-readiness.ts";
import { getSharedControlUiE2ePreview } from "./control-ui-e2e-shared-preview.ts";
import { createControlUiMockDeferredRequests } from "./control-ui-mock-deferred-requests.ts";
import {
  createControlUiMockPreferences,
  type ControlUiMockPreferenceScope,
} from "./control-ui-mock-preferences.ts";
import { createControlUiMockPresence } from "./control-ui-mock-presence.ts";
import { createControlUiMockReactions } from "./control-ui-mock-reactions.ts";
import {
  createControlUiMockMethodDelays,
  shouldWaitForControlUiMockRoster,
} from "./control-ui-mock-request-gates.ts";
import { createControlUiMockResponses } from "./control-ui-mock-responses.ts";
import {
  normalizeScenario,
  type ControlUiMockGatewayScenario,
  type NormalizedControlUiMockGatewayScenario,
} from "./control-ui-mock-scenario.ts";
import { createControlUiMockSessionSubscriptions } from "./control-ui-mock-session-subscriptions.ts";
import { parseControlUiMockRequestFrame } from "./control-ui-mock-wire.ts";
import { createControlUiPaneRuntimeTestAdapterScript } from "./control-ui-pane-runtime.test-support.ts";
import {
  createControlUiSessionFixtures,
  type ControlUiSessionFixture,
} from "./control-ui-session-fixtures.ts";

export type {
  ControlUiMockGateway,
  ControlUiMockRequestHandler,
  MockGatewayControls,
  MockGatewayRequest,
  MockGatewayWindow,
} from "./control-ui-e2e-contract.ts";

export {
  captureControlUiE2eFailureDiagnostics,
  installControlUiRpcDiagnostics,
} from "./control-ui-e2e-diagnostics.ts";
export { controlUiE2eWaitTimeoutMs, waitForConfirmModal } from "./control-ui-e2e-readiness.ts";
export {
  controlUiBundledGatewayUrl,
  controlUiBundledSettingsStorageKey,
  controlUiSessionPath,
  controlUiSessionUrl,
  navigateToControlUiSession,
} from "./control-ui-e2e-session-urls.ts";

export function createControlUiMockSameOriginGatewayScript(): string {
  return `;(${installControlUiMockSameOriginGateway.toString()})();`;
}

function installControlUiMockSameOriginGateway() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  (
    window as Window & {
      ["__OPENCLAW_NATIVE_CONTROL_AUTH__"]?: { gatewayUrl: string };
    }
  )["__OPENCLAW_NATIVE_CONTROL_AUTH__"] = {
    gatewayUrl: `${protocol}//${window.location.host}`,
  };
}

type ControlUiRouteTarget = {
  hash?: string;
  pathname?: string;
  pathnamePrefix?: string;
  routeId: string;
  search?: string;
};

const CONTROL_UI_ROUTE_TIMEOUT_MS = 60_000;

export async function waitForControlUiRoute(page: Page, target: ControlUiRouteTarget) {
  try {
    const handle = await page.waitForFunction(
      (expected) => {
        const snapshot = window.openclawControlUi?.snapshot();
        const state = snapshot?.route;
        const pathname = window.location.pathname;
        const browserPathname = (value: string) => {
          const url = new URL(window.location.href);
          url.pathname = value;
          return url.pathname;
        };
        return (
          snapshot?.routeReady === true &&
          state?.status === "success" &&
          state.matches[0]?.routeId === expected.routeId &&
          state.resolvedLocation !== null &&
          browserPathname(state.resolvedLocation.pathname) === pathname &&
          state.pendingMatches.length === 0 &&
          (expected.pathname === undefined || pathname === browserPathname(expected.pathname)) &&
          (expected.pathnamePrefix === undefined ||
            pathname.startsWith(browserPathname(expected.pathnamePrefix))) &&
          (expected.search === undefined || window.location.search === expected.search) &&
          (expected.hash === undefined || window.location.hash === expected.hash)
        );
      },
      target,
      { timeout: CONTROL_UI_ROUTE_TIMEOUT_MS },
    );
    await handle.dispose();
  } catch (error) {
    const state = await page.evaluate(() => {
      return {
        hash: window.location.hash,
        pathname: window.location.pathname,
        router: window.openclawControlUi?.snapshot().route ?? null,
        search: window.location.search,
      };
    });
    throw new Error(
      `Control UI route did not settle at ${JSON.stringify(target)}; current state: ${JSON.stringify(state)}`,
      { cause: error },
    );
  }
}

export async function waitForControlUiSettingsTakeover(
  page: Page,
  routeId: "appearance" | "profile" = "appearance",
): Promise<{ search: Locator; sidebar: Locator }> {
  await waitForControlUiRoute(page, { pathname: `/settings/${routeId}`, routeId });
  const sidebar = page.locator(".settings-sidebar");
  const search = sidebar.getByRole("searchbox", { name: "Search settings" });
  await page.locator(".sidebar-shell").waitFor({ state: "hidden" });
  await search.waitFor({ state: "visible" });
  return { search, sidebar };
}

const require = createRequire(import.meta.url);
const json5EsmPath = require.resolve("json5/dist/index.mjs");
const json5BrowserSource = readFileSync(require.resolve("json5/dist/index.min.js"), "utf8");

export { installControlUiMockBootstrapDocument } from "./control-ui-bootstrap-fixture.ts";
export { defaultControlUiFeatureMethods } from "./control-ui-e2e-defaults.ts";

export type { ControlUiMockGatewayScenario } from "./control-ui-mock-scenario.ts";

export type ControlUiE2eServer = {
  baseUrl: string;
  close: () => Promise<void>;
};

export type ControlUiE2eProductionServer = ControlUiE2eServer & {
  replaceBuild: (nextDir: string, previousDir: string) => Promise<void>;
};

type ControlUiE2eServerOptions = {
  source?: boolean;
};

const DEFAULT_CONTROL_UI_E2E_BUILD_INFO: ControlUiBuildInfo = {
  version: "2026.7.10",
  commit: "0123456789abcdef0123456789abcdef01234567",
  commitAt: "2026-07-10T11:22:33.000Z",
  builtAt: "2026-07-10T12:34:56.000Z",
  branch: null,
  dirty: false,
  release: false,
  buildId: "e2e",
};

export async function reconnectMockGateway(
  page: Page,
  gateway: MockGatewayControls,
  bootId?: string,
): Promise<void> {
  const socketCount = await gateway.getSocketCount();
  if (bootId) {
    await gateway.setGatewayBootId(bootId);
  }
  await gateway.setOnline(false);
  await page.waitForFunction(
    () => {
      return window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting";
    },
    undefined,
    { timeout: controlUiE2eWaitTimeoutMs },
  );
  await page.waitForFunction(
    (previousSocketCount) =>
      ((window as MockGatewayWindow).openclawControlUiE2eGateway?.socketCount() ?? 0) >
      previousSocketCount,
    socketCount,
    { timeout: controlUiE2eWaitTimeoutMs },
  );
  await gateway.setOnline(true);
  await page.waitForFunction(
    () => {
      return window.openclawControlUi?.snapshot().gatewayPhase === "connected";
    },
    undefined,
    { timeout: controlUiE2eWaitTimeoutMs },
  );
}

function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../..");
}

export {
  canRunPlaywrightChromium,
  resolvePlaywrightChromiumExecutablePath,
  systemChromiumExecutableCandidates,
} from "./playwright-chromium.ts";

export async function pauseVirtualClock(page: Page): Promise<void> {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 5_000);
}

export async function startControlUiE2eServer(
  buildInfo?: ControlUiBuildInfo,
  options: ControlUiE2eServerOptions = {},
): Promise<ControlUiE2eServer> {
  const sharedPreview = getSharedControlUiE2ePreview();
  if (sharedPreview && buildInfo === undefined && options.source !== true) {
    return {
      baseUrl: sharedPreview.baseUrl,
      close: async () => {},
    };
  }
  extendControlUiE2eWaitTimeoutForSourceServer();
  const resolvedBuildInfo = normalizeControlUiBuildInfo(
    buildInfo ?? DEFAULT_CONTROL_UI_E2E_BUILD_INFO,
  );
  const [
    { createServer },
    { controlUiLocaleModulesPlugin },
    { controlUiSolidPlugin },
    { controlUiPluginDistributionsPlugin },
    {
      commonJsOptimizeDeps,
      controlUiRuntimeDefines,
      resolveExternalPackageAliasesForVite,
      resolveSourcePackageAliasesForVite,
      resolveTsconfigPathAliasesForVite,
    },
  ] = await Promise.all([
    import("vite"),
    import("../../config/control-ui-locales.ts"),
    import("../../config/control-ui-solid.ts"),
    import("../../config/control-ui-plugin-distributions.ts"),
    import("../../vite.config.ts"),
  ]);
  const repoRoot = resolveRepoRoot();
  const uiRoot = path.join(repoRoot, "ui");
  const port = await resolveAvailableLoopbackPort();
  const server = await createServer({
    base: "/",
    cacheDir: path.join(repoRoot, ".artifacts", "control-ui-e2e-vite"),
    clearScreen: false,
    configFile: false,
    define: controlUiRuntimeDefines("serve", resolvedBuildInfo),
    logLevel: "error",
    optimizeDeps: {
      include: ["ipaddr.js", "@solidjs/testing-library", ...commonJsOptimizeDeps],
    },
    publicDir: path.join(uiRoot, "public"),
    plugins: [
      controlUiSolidPlugin(),
      controlUiLocaleModulesPlugin(),
      controlUiPluginDistributionsPlugin(repoRoot, new Set()),
    ],
    resolve: {
      alias: [
        { find: "json5", replacement: json5EsmPath },
        ...resolveExternalPackageAliasesForVite(),
        ...resolveSourcePackageAliasesForVite(),
        ...resolveTsconfigPathAliasesForVite(),
      ],
    },
    root: uiRoot,
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
    },
  });
  await server.listen(port);
  return {
    baseUrl: resolveServerBaseUrl(server),
    close: () => server.close(),
  };
}

function controlUiE2eGatewayAssetPathPlugin(outDir: string, assetEncoding?: "identity"): Plugin {
  const assetRoot = `${path.resolve(outDir, "assets")}${path.sep}`;
  return {
    name: "control-ui-e2e-gateway-asset-paths",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "";
        const assetsIndex = url.indexOf("/assets/");
        if (assetsIndex > 0) {
          req.url = url.slice(assetsIndex);
        }
        const assetPath = path.resolve(outDir, `.${(req.url ?? "").split("?")[0]}`);
        if (assetPath.startsWith(assetRoot)) {
          void stat(assetPath).then(
            (file) => {
              if (file.isFile()) {
                if (assetEncoding) {
                  req.headers["accept-encoding"] = assetEncoding;
                }
                res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
              }
              next();
            },
            () => next(),
          );
          return;
        }
        next();
      });
    },
  };
}

function controlUiE2ePreviewConfigPlugin(
  bootstrapConfig: Record<string, unknown> = {
    basePath: "/",
    assistantName: "",
    assistantAvatar: "",
    communityInvite: true,
  },
): Plugin {
  return {
    name: "control-ui-e2e-preview-config",
    configurePreviewServer(server) {
      server.middlewares.use(CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(bootstrapConfig));
      });
    },
  };
}

function createBundledControlUiE2eConfig(
  controlUiViteConfig: (options: {
    outDir?: string;
    buildInfo?: ControlUiBuildInfo;
  }) => InlineConfig,
  outDir: string,
): InlineConfig {
  const config = controlUiViteConfig({ outDir, buildInfo: DEFAULT_CONTROL_UI_E2E_BUILD_INFO });
  const uiRoot = path.join(resolveRepoRoot(), "ui");
  return {
    ...config,
    base: "/",
    configFile: false,
    logLevel: "error" as const,
    root: uiRoot,
  };
}

export async function buildProductionControlUiE2e(
  outDir: string,
  buildId: string,
  options: ControlUiE2eBuildOptions = {},
): Promise<void> {
  await buildControlUiE2e(outDir, buildId, options, "--production-build");
}

async function buildControlUiE2e(
  outDir: string,
  buildId: string,
  options: ControlUiE2eBuildOptions,
  command: "--production-build" | "--production-preview-build" | "--bundled-build",
): Promise<void> {
  const repoRoot = resolveRepoRoot();
  const uiRoot = path.join(repoRoot, "ui");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    OPENCLAW_CONTROL_UI_BUILD_ID: buildId,
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VITEST")) {
      delete env[key];
    }
  }
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(import.meta.url),
      command,
      outDir,
      ...(options.includeBootGroups === false ? ["--individual-boot-modules"] : []),
      ...(options.protocolVersion === undefined
        ? []
        : [`--protocol-version=${options.protocolVersion}`]),
    ],
    {
      cwd: uiRoot,
      encoding: "utf8",
      env,
      stdio: ["ignore", "inherit", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `Production Control UI build failed (exit ${result.status ?? "unknown"}):\n${result.stderr || result.error?.message || "See streamed build output above."}`,
    );
  }
}

export async function refreshProductionControlUiE2e(
  outDir: string,
  buildId: string,
): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    OPENCLAW_CONTROL_UI_BUILD_ID: buildId,
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VITEST")) {
      delete env[key];
    }
  }
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `const { refreshControlUiBuildOutput, resolveControlUiBuildInfo } =
await import(process.argv[1]);
await refreshControlUiBuildOutput(process.argv[2], resolveControlUiBuildInfo());`,
      new URL("../../vite.config.ts", import.meta.url).href,
      outDir,
    ],
    {
      cwd: path.join(resolveRepoRoot(), "ui"),
      encoding: "utf8",
      env,
      stdio: ["ignore", "inherit", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `Production Control UI identity refresh failed (exit ${result.status ?? "unknown"}):\n${result.stderr || result.error?.message || "See streamed build output above."}`,
    );
  }
}

async function runProductionControlUiBuild(
  outDir: string,
  options: ControlUiE2eBuildOptions = {},
  buildKind: "production" | "production-preview" | "bundled" = "production",
): Promise<void> {
  const [{ build }, { default: controlUiViteConfig }] = await Promise.all([
    import("vite"),
    import("../../vite.config.ts"),
  ]);
  const config =
    buildKind === "bundled"
      ? createBundledControlUiE2eConfig(controlUiViteConfig, outDir)
      : controlUiViteConfig({ outDir });
  const plugins =
    buildKind === "production"
      ? config.plugins
      : config.plugins?.filter(
          (plugin) =>
            !(plugin && "name" in plugin && plugin.name === "control-ui-precompressed-assets"),
        );
  await build({
    ...config,
    plugins: [
      plugins,
      ...(await controlUiE2eBuildPlugins(options)),
      ...(buildKind !== "bundled"
        ? []
        : [
            {
              name: "control-ui-e2e-source-maps",
              outputOptions(output) {
                return { ...output, sourcemapExcludeSources: true };
              },
            } satisfies Plugin,
          ]),
    ],
    configFile: false,
    logLevel: "info",
    root: path.join(resolveRepoRoot(), "ui"),
  });
}

export async function startBuiltControlUiE2eServer(
  outDir: string,
  bootstrapConfig?: Record<string, unknown>,
  port?: number,
  assetEncoding?: "identity",
): Promise<ControlUiE2eProductionServer> {
  const [{ preview }, { default: controlUiViteConfig }] = await Promise.all([
    import("vite"),
    import("../../vite.config.ts"),
  ]);
  const sharedConfig = createBundledControlUiE2eConfig(controlUiViteConfig, outDir);
  const publication = createControlUiE2eBuildPublication(outDir);
  const server = await preview({
    ...sharedConfig,
    plugins: [
      publication.plugin,
      ...(sharedConfig.plugins ?? []),
      controlUiE2eGatewayAssetPathPlugin(outDir, assetEncoding),
      controlUiE2ePreviewConfigPlugin(bootstrapConfig),
    ],
    preview: {
      host: "127.0.0.1",
      port: port ?? (await resolveAvailableLoopbackPort()),
      strictPort: true,
    },
  });
  try {
    return {
      baseUrl: resolveServerBaseUrl(server),
      close: () => server.close(),
      replaceBuild: publication.replaceBuild,
    };
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
}

export async function startBundledControlUiE2eServer(outDir: string): Promise<ControlUiE2eServer> {
  await buildControlUiE2e(outDir, DEFAULT_CONTROL_UI_E2E_BUILD_INFO.buildId, {}, "--bundled-build");
  return startBuiltControlUiE2eServer(outDir, undefined, undefined, "identity");
}

export async function startProductionControlUiE2eServer(
  outDir: string,
  buildId: string,
  bootstrapConfig?: Record<string, unknown>,
  options: ControlUiE2eBuildOptions = {},
): Promise<ControlUiE2eProductionServer> {
  await buildControlUiE2e(outDir, buildId, options, "--production-preview-build");
  return startBuiltControlUiE2eServer(outDir, bootstrapConfig);
}

export async function startCopiedProductionControlUiE2eServer(
  sourceRoot: string,
  outDir: string,
  buildId: string,
  bootstrapConfig?: Record<string, unknown>,
): Promise<ControlUiE2eProductionServer> {
  await cp(sourceRoot, outDir, { recursive: true, dereference: true });
  await refreshProductionControlUiE2e(outDir, buildId);
  return startBuiltControlUiE2eServer(outDir, bootstrapConfig);
}

function resolveServerBaseUrl(server: ViteDevServer | PreviewServer): string {
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Control UI E2E server did not expose a TCP port");
  }
  return `http://127.0.0.1:${address.port}/`;
}

export function createControlUiMockBootstrapConfig(scenario: ControlUiMockGatewayScenario = {}) {
  return buildControlUiMockBootstrapConfig(normalizeScenario(scenario));
}

export function createControlUiMockGatewayInitScript(
  scenario: ControlUiMockGatewayScenario = {},
): string {
  return serializeControlUiMockGatewayInitScript(normalizeScenario(scenario));
}

function serializeControlUiMockGatewayInitScript(
  scenario: NormalizedControlUiMockGatewayScenario,
): string {
  const input = {
    protocolVersion: PROTOCOL_VERSION,
    scenario,
  };
  return `${createControlUiPaneRuntimeTestAdapterScript()}\n${json5BrowserSource}\n;(() => { const __name = (target) => target; (${installControlUiMockGateway.toString()})(${JSON.stringify(input)}, globalThis.JSON5.parse, ${createControlUiSessionFixtures.toString()}, ${createControlUiAttachmentFacts.toString()}, ${createControlUiMockResponses.toString()}, ${createControlUiMockDeferredRequests.toString()}, ${createControlUiMockSessionSubscriptions.toString()}, ${createControlUiMockPresence.toString()}, ${createControlUiMockReactions.toString()}, ${createControlUiMockPreferences.toString()}, ${parseControlUiMockRequestFrame.toString()}, ${createControlUiMockMethodDelays.toString()}); })();`;
}

function installControlUiMockGateway(
  input: {
    protocolVersion: number;
    scenario: NormalizedControlUiMockGatewayScenario;
  },
  parseJson5: (raw: string) => unknown,
  createSessions: typeof createControlUiSessionFixtures,
  createAttachmentFacts: typeof createControlUiAttachmentFacts,
  createResponses: typeof createControlUiMockResponses,
  createDeferredRequests: typeof createControlUiMockDeferredRequests,
  createSubscriptions: typeof createControlUiMockSessionSubscriptions,
  createPresence: typeof createControlUiMockPresence,
  createReactions: typeof createControlUiMockReactions,
  createPreferences: typeof createControlUiMockPreferences,
  parseFrame: typeof parseControlUiMockRequestFrame,
  createMethodDelays: typeof createControlUiMockMethodDelays,
) {
  const NativeWebSocket = window.WebSocket;
  type DeferredResponse = {
    isOpen: () => boolean;
    method: string;
    params?: unknown;
    respond: (response: unknown, defaultResponse?: boolean) => void;
  };
  type MockTerminalSession = {
    sessionId: string;
    agentId: string;
    shell: string;
    cwd: string;
    confined: boolean;
    attached: boolean;
    owner: "conn";
    createdAtMs: number;
    buffer: string;
    seq: number;
  };

  const scenario = input.scenario;
  const serverBuildIdStateKey = "openclaw.control-ui-e2e.serverBuildId";
  let serverBuildId = scenario.serverBuildId;
  let gatewayBootId =
    new URL(window.location.href).searchParams.get("mockGatewayBootId")?.trim() ||
    scenario.gatewayBootId;
  try {
    serverBuildId = window.sessionStorage.getItem(serverBuildIdStateKey)?.trim() || serverBuildId;
  } catch {}
  (window as MockGatewayWindow)["__OPENCLAW_CONTROL_UI_BASE_PATH__"] = scenario.basePath;
  const protocolVersion = input.protocolVersion;
  const hasStartupConfig = hasOwn(scenario.methodResponses, "config.get");
  const methodResponseOverridesStorageKey = "openclaw.control-ui-e2e.method-responses.v1";
  const canonicalSessionsStorageKey = "openclaw.control-ui-e2e.canonical-sessions.v1";
  const methodResponseOverrides: Record<string, unknown> = {};
  try {
    const storedOverrides = window.sessionStorage.getItem(methodResponseOverridesStorageKey);
    const parsedOverrides = storedOverrides ? (JSON.parse(storedOverrides) as unknown) : null;
    if (isRecord(parsedOverrides)) {
      Object.assign(methodResponseOverrides, parsedOverrides);
      Object.assign(scenario.methodResponses, parsedOverrides);
    }
  } catch {}
  const requests: MockGatewayRequest[] = [];
  const requestHandlers = new Map<string, ControlUiMockRequestHandler>();
  const methodDelays = createMethodDelays(scenario.methodDelays);
  const pendingApprovals = new Map<string, Map<string, Record<string, unknown>>>();
  let canonicalSessionRows = scenario.sessions;
  let hasCanonicalSessionsOverride = false;
  try {
    const storedCanonicalSessions = window.sessionStorage.getItem(canonicalSessionsStorageKey);
    const parsedCanonicalSessions = storedCanonicalSessions
      ? (JSON.parse(storedCanonicalSessions) as unknown)
      : null;
    if (Array.isArray(parsedCanonicalSessions)) {
      canonicalSessionRows = parsedCanonicalSessions as ControlUiSessionFixture[];
      hasCanonicalSessionsOverride = true;
    }
  } catch {}
  const sessions = createSessions(
    {
      rows: canonicalSessionRows,
      mainKey: scenario.mainSessionKey,
      models: scenario.models,
      hasMessages: (row) => {
        if (typeof row.key !== "string") {
          return undefined;
        }
        for (const method of ["chat.startup", "chat.history"]) {
          const { value } = responseFixtures.select(method, { sessionKey: row.key }, false);
          if (isRecord(value) && Array.isArray(value.messages)) {
            return value.messages.length > 0 || value.hasMore === true;
          }
        }
        return chatHistoryMessages(row.key).length > 0;
      },
    },
    isRecord,
  );
  if (hasCanonicalSessionsOverride) {
    sessions.replaceCanonicalList(canonicalSessionRows);
  }
  function persistCanonicalSessions(rows: unknown[]): void {
    hasCanonicalSessionsOverride = true;
    try {
      window.sessionStorage.setItem(canonicalSessionsStorageKey, JSON.stringify(rows));
    } catch {}
  }
  const subscriptionRouting = createSubscriptions(scenario, isRecord);
  const terminalSessions = new Map<string, MockTerminalSession>();
  let terminalSessionSequence = 0;
  const sockets: Array<{
    readonly url: string;
    socket?: MockWebSocket;
  }> = [];
  const preferenceFixtures = createPreferences(
    {
      seed: scenario.bootstrapPreferences,
      methodResponses: scenario.methodResponses,
      hasRequestHandler: (method) => requestHandlers.has(method),
      connections: () => sockets.flatMap(({ socket }) => (socket ? [socket] : [])),
      publish: (socket, payload) => emitGatewayEvent(socket, "users.prefs.changed", payload),
    },
    isRecord,
  );
  let sessionMessageEventIndex = 0;
  let sessionMessageEventTimer: number | null = null;
  const offlineStateKey = "openclaw.control-ui-e2e.gatewayOffline";
  const groupsStateKey = "openclaw.control-ui-e2e.sessionGroups";
  let groupsState: {
    names: string[];
    defaults: Record<string, { cwd?: string; worktree?: boolean }>;
    sectionOrder: string[];
    renames: Array<{ from: string; to: string | null }>;
  } = {
    names: [...input.scenario.sessionGroups],
    defaults: { ...input.scenario.sessionGroupDefaults },
    sectionOrder: [],
    renames: [],
  };
  const responseFixtures = createResponses(
    {
      methodResponses: scenario.methodResponses,
      defaultAgentId: scenario.defaultAgentId,
      agentModel: scenario.agentModel,
      startupPendingResponses: scenario.startupPendingResponses,
      sessions,
      groupRenames: () => groupsState.renames,
    },
    isRecord,
  );
  const deferredRequests = createDeferredRequests<DeferredResponse>(
    scenario,
    responseFixtures.matches,
    responseFixtures.matchesExact,
  );
  let online = true;
  try {
    online = window.sessionStorage.getItem(offlineStateKey) !== "1";
  } catch {}
  try {
    const rawGroups = window.sessionStorage.getItem(groupsStateKey);
    if (rawGroups) {
      groupsState = JSON.parse(rawGroups) as typeof groupsState;
      groupsState.sectionOrder ??= [];
      groupsState.defaults ??= {};
    }
  } catch {}
  let seq = 0;
  const configStateKey = "openclaw.control-ui-e2e.configState";
  type MockConfigSnapshot = Record<string, unknown> & {
    raw: string | null;
    config: unknown;
    hash: string;
    configRevisionHash: string | null;
    appliedConfigHash: string | null;
  };
  let configRevision = 0n;
  let configFixture = scenario.methodResponses["config.get"];
  const configScriptOnLoad = isConfigScript(configFixture);
  let rawFileOnLoad = hasRawConfig(configFixture) ? configFixture : null;
  let configState: MockConfigSnapshot | null = null;
  let refreshedDefaults: { config: unknown; runtimeConfig: unknown } | undefined;
  let configReadbackIndexes = new Set<number>();
  try {
    const raw = window.sessionStorage.getItem(configStateKey);
    const stored: unknown = raw ? JSON.parse(raw) : null;
    if (isRecord(stored) && typeof stored.revision === "string") {
      configRevision = BigInt(stored.revision);
      configState = readMockSnapshot(stored.snapshot, true);
      if (
        configScriptOnLoad ||
        fixtureRejected(configFixture) ||
        (configHash(configFixture) &&
          hasOwn(methodResponseOverrides, "config.get") &&
          (configState || (hasStartupConfig && sameConfigFile(configFixture, stored.fixture)))) ||
        projectsConfigFile(configFixture, stored.fixture)
      ) {
        if (
          configScriptOnLoad &&
          Array.isArray(stored.readbacks) &&
          preferenceFixtures.sameValue(configFixture, stored.readScript)
        ) {
          configReadbackIndexes = new Set<number>(stored.readbacks);
        }
        configFixture = stored.fixture;
        rawFileOnLoad = hasRawConfig(stored.rawFileOnLoad) ? stored.rawFileOnLoad : null;
      } else if (!sameConfigFile(configFixture, stored.fixture)) {
        configState = null;
      }
      if (configState && isRecord(stored.defaults)) {
        refreshedDefaults = {
          config: stored.defaults.config,
          runtimeConfig: stored.defaults.runtimeConfig,
        };
      }
    }
  } catch {}

  function reserveConfigRevisions(file: unknown) {
    if (!isRecord(file)) {
      return false;
    }
    const before = configRevision;
    for (const label of [file.hash, file.configRevisionHash, file.appliedConfigHash]) {
      const digits = typeof label === "string" && /^mock-config-hash-([1-9]\d*)$/.exec(label)?.[1];
      if (digits) {
        const revision = BigInt(digits);
        if (revision > configRevision) {
          configRevision = revision;
        }
      }
    }
    return configRevision > before;
  }

  function persistMockConfig(snapshot: MockConfigSnapshot | null = configState) {
    configState = snapshot;
    if (!snapshot) {
      refreshedDefaults = undefined;
    }
    try {
      window.sessionStorage.setItem(
        configStateKey,
        JSON.stringify({
          snapshot,
          revision: configRevision.toString(),
          fixture: configFixture,
          readbacks: [...configReadbackIndexes],
          readScript: configReadbackIndexes.size
            ? scenario.methodResponses["config.get"]
            : undefined,
          defaults: refreshedDefaults,
          rawFileOnLoad,
        }),
      );
    } catch {}
  }

  function isConfigScript(value: unknown): boolean {
    return responseFixtures.sequence(value) !== null || responseFixtures.cases(value) !== null;
  }

  function hasRawConfig(value: unknown) {
    return isRecord(value) && typeof value.raw === "string";
  }

  function structuredConfigFields(value: Record<string, unknown>) {
    return ["parsed", "sourceConfig", "resolved"].filter((key) => isRecord(value[key]));
  }

  function hasFileContents(value: unknown) {
    return (
      hasRawConfig(value) ||
      (isRecord(value) && isRecord(value.config) && structuredConfigFields(value).length > 0)
    );
  }

  function authoredConfig(value: Record<string, unknown>) {
    const fallback = value.parsed ?? value.sourceConfig ?? value.resolved ?? value.config;
    return typeof value.raw === "string" ? parseMockConfig(value.raw, fallback) : fallback;
  }

  function sameConfigFile(view: unknown, file: unknown) {
    const hash = configHash(view);
    if (!hash || !isRecord(view) || !isRecord(file)) {
      return preferenceFixtures.sameValue(file, view);
    }
    if (hash !== configHash(file)) {
      return false;
    }
    if (hasRawConfig(view) && hasRawConfig(file)) {
      return view.raw === file.raw;
    }
    return (
      preferenceFixtures.sameValue(authoredConfig(view), authoredConfig(file)) &&
      ["config", "sourceConfig", "resolved"].every((key) =>
        preferenceFixtures.sameValue(view[key], file[key]),
      )
    );
  }

  function fullSaveFixture(value: unknown) {
    const versionedConfig = isRecord(value) && isRecord(value.config) && configHash(value) !== null;
    return readMockSnapshot(value, versionedConfig);
  }

  function isLimitedView(view: unknown, file: unknown = configFixture) {
    return (
      isRecord(view) &&
      view.raw === null &&
      (view.parsed === null || (view.exists === false && !hasOwn(view, "parsed"))) &&
      (hasFileContents(file) ||
        (hasFileContents(configState) && !preferenceFixtures.sameValue(view, file)))
    );
  }

  function isConfigStatusFor(view: Record<string, unknown>, file: Record<string, unknown>) {
    return (
      configHash(view) !== null &&
      view.hash === file.hash &&
      isRecord(view.config) &&
      (hasOwn(view, "configRevisionHash") || hasOwn(view, "appliedConfigHash")) &&
      isRecord(file.config ?? readMockSnapshot(file)?.config)
    );
  }

  function projectsConfigFile(view: unknown, file: unknown) {
    if (isLimitedView(view, file)) {
      return true;
    }
    const hash = configHash(view);
    if (!hash || !isRecord(view)) {
      return false;
    }
    const current = hash === configState?.hash ? configState : file;
    if (!isRecord(current) || hash !== configHash(current)) {
      return false;
    }
    const status = isConfigStatusFor(view, current);
    if (!hasFileContents(current) && !status) {
      return false;
    }
    if (hasOwn(view, "raw") && view.raw !== current.raw && !(status && view.raw === null)) {
      return false;
    }
    const fields = structuredConfigFields(view);
    const confirmed = current === configState && (hasRawConfig(view) || fields.length > 0);
    if (!confirmed && !status) {
      if (current !== configState && hasOwn(view, "raw")) {
        return false;
      }
      if (hasRawConfig(current) && fields.length === 0) {
        return true;
      }
      if (hasOwn(view, "config") && !preferenceFixtures.sameValue(view.config, current.config)) {
        return false;
      }
    }
    const authored = authoredConfig(current);
    const source = current.sourceConfig ?? current.resolved ?? authored;
    return fields.every((key) =>
      preferenceFixtures.sameValue(
        view[key],
        key === "parsed" ? authored : (current[key] ?? source),
      ),
    );
  }

  function configDefaults() {
    if (refreshedDefaults) {
      return refreshedDefaults;
    }
    const fixture = readMockSnapshot(configFixture, true);
    const source = fixture ? mockConfigSource(fixture) : {};
    const config = fixture?.config ?? {};
    return {
      config: withFixtureDefaults(source, {}, config),
      runtimeConfig: withFixtureDefaults(source, {}, fixture?.runtimeConfig ?? config),
    };
  }

  function refreshConfigView(saved: Record<string, unknown>, view: Record<string, unknown>) {
    const updated = { ...saved, ...view };
    if (view.raw === null && hasRawConfig(saved)) {
      updated.raw = saved.raw;
    }
    if (!hasFileContents(saved) && !preferenceFixtures.sameValue(saved.config, updated.config)) {
      updated.sourceConfig = authoredConfig(saved);
    }
    if (!hasOwn(view, "runtimeConfig") && isRecord(saved.runtimeConfig)) {
      updated.runtimeConfig = withFixtureDefaults(
        saved.config,
        updated.config,
        saved.runtimeConfig,
      );
    }
    return updated;
  }

  function refreshSavedConfig(saved: MockConfigSnapshot, view: Record<string, unknown>) {
    const updated = refreshConfigView(saved, view);
    const before = saved.runtimeConfig ?? saved.config;
    const after = updated.runtimeConfig ?? updated.config;
    if (
      !preferenceFixtures.sameValue(saved.config, updated.config) ||
      !preferenceFixtures.sameValue(before, after)
    ) {
      const defaults = configDefaults();
      const source = mockConfigSource(saved);
      const inherited = (value: unknown) => withFixtureDefaults(source, {}, value);
      const refresh = (oldValue: unknown, newValue: unknown, baseline: unknown) =>
        withFixtureDefaults(inherited(oldValue), inherited(newValue), baseline);
      refreshedDefaults = {
        config: refresh(saved.config, updated.config, defaults.config),
        runtimeConfig: refresh(before, after, defaults.runtimeConfig),
      };
    }
    return readMockSnapshot(updated, true);
  }

  function selectConfigFixture(next: unknown, scriptIndex?: number) {
    if (
      scriptIndex !== undefined &&
      configReadbackIndexes.has(scriptIndex) &&
      configHash(next) !== configState?.hash
    ) {
      return false;
    }
    if (projectsConfigFile(next, configFixture)) {
      const current = configState ?? (isRecord(configFixture) ? { ...configFixture } : null);
      if (current && isRecord(next) && next.hash === current.hash && !isLimitedView(next)) {
        for (const key of ["configRevisionHash", "appliedConfigHash"] as const) {
          const value = next[key];
          if (value === null || typeof value === "string") {
            current[key] = value;
          }
        }
        for (const key of ["valid", "issues", "warnings", "legacyIssues", "writeError"]) {
          if (hasOwn(next, key)) {
            current[key] = next[key];
          }
        }
        if (typeof next.applyFailed === "boolean") {
          current.applyFailed = next.applyFailed;
        } else if (hasOwn(next, "applyFailed") || hasOwn(next, "appliedConfigHash")) {
          delete current.applyFailed;
        }
        const status = isConfigStatusFor(next, current);
        if (!configState) {
          configFixture = status ? refreshConfigView(current, next) : current;
        } else {
          if (hasOwn(next, "raw") || structuredConfigFields(next).length > 0 || status) {
            configState = refreshSavedConfig(configState, next);
          }
          if (scriptIndex !== undefined) {
            configReadbackIndexes.add(scriptIndex);
          }
        }
      }
      persistMockConfig();
      return false;
    }
    if (rawFileOnLoad && (!configHash(next) || !hasFileContents(next))) {
      return false;
    }
    const sameConfiguredFile = sameConfigFile(next, configFixture);
    configFixture = next;
    persistMockConfig(sameConfiguredFile ? configState : null);
    return isRecord(next) && isRecord(next.config);
  }

  function mockConfigSource(snapshot: MockConfigSnapshot) {
    return (
      snapshot.sourceConfig ??
      snapshot.resolved ??
      parseMockConfig(snapshot.raw, isRecord(snapshot.parsed) ? snapshot.parsed : snapshot.config)
    );
  }

  function withFixtureDefaults(before: unknown, after: unknown, effective: unknown): unknown {
    if (preferenceFixtures.sameValue(before, after)) {
      return effective;
    }
    if ((!isRecord(effective) && !isRecord(before)) || (after !== undefined && !isRecord(after))) {
      return after;
    }
    const previous = isRecord(before) ? before : {};
    const projected: Record<string, unknown> = isRecord(effective) ? { ...effective } : {};
    for (const key of Object.keys({ ...previous, ...after })) {
      const next = withFixtureDefaults(previous[key], after?.[key], projected[key]);
      if (next === undefined) {
        delete projected[key];
      } else {
        projected[key] = next;
      }
    }
    return after === undefined && Object.keys(projected).length === 0 ? undefined : projected;
  }

  function writeMockConfig(
    snapshot: MockConfigSnapshot,
    method: "config.set" | "config.apply" | "config.patch",
    config: Record<string, unknown>,
    raw: string | null,
    previous: unknown,
    parsed: Record<string, unknown>,
  ) {
    reserveConfigRevisions(snapshot);
    const hash = `mock-config-hash-${++configRevision}`;
    const defaults = configDefaults();
    const project = (effective: unknown, inherited: unknown) =>
      withFixtureDefaults({}, withFixtureDefaults(previous, parsed, effective), inherited);
    const wasApplied =
      snapshot.appliedConfigHash === (snapshot.configRevisionHash ?? snapshot.hash);
    const appliesRevision = method === "config.apply" || (method === "config.patch" && wasApplied);
    const saved: MockConfigSnapshot = {
      ...snapshot,
      exists: true,
      raw,
      ...(isRecord(snapshot.parsed) || (snapshot.valid === false && snapshot.parsed === null)
        ? { parsed }
        : {}),
      config: project(snapshot.config, defaults.config),
      ...(isRecord(snapshot.sourceConfig) ? { sourceConfig: config } : {}),
      ...(isRecord(snapshot.resolved) ? { resolved: config } : {}),
      ...(isRecord(snapshot.runtimeConfig)
        ? { runtimeConfig: project(snapshot.runtimeConfig, defaults.runtimeConfig) }
        : {}),
      valid: true,
      issues: [],
      hash,
      configRevisionHash: hash,
      appliedConfigHash: appliesRevision ? hash : snapshot.appliedConfigHash,
    };
    delete saved.applyFailed;
    delete saved.writeError;
    persistMockConfig(saved);
    return saved;
  }

  function persistGroupsState(): void {
    try {
      window.sessionStorage.setItem(groupsStateKey, JSON.stringify(groupsState));
    } catch {}
  }

  function groupsPayload(): {
    groups: Array<{ name: string; position: number }>;
    sectionOrder: string[];
  } {
    return {
      groups: groupsState.names.map((name, position) => ({ name, position })),
      sectionOrder: [...groupsState.sectionOrder],
    };
  }

  function groupDefaultsPayload() {
    return {
      defaults: groupsState.names.map((name) => ({ name, ...groupsState.defaults[name] })),
    };
  }

  function normalizedGroupNames(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const raw of value) {
      const name = typeof raw === "string" ? raw.trim() : "";
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key);
  }

  type CommittedChatInput = {
    sessionId: string;
    runId: string;
    message: Record<string, unknown> & { __openclaw: { id: string; seq: number } };
  };
  const chatInputsStorageKey = "openclaw.control-ui-e2e.chatInputs";
  let committedChatInputs: CommittedChatInput[] = [];
  let historyMessagesOverridden = false;
  try {
    const stored = window.sessionStorage.getItem(chatInputsStorageKey);
    if (stored) {
      committedChatInputs = JSON.parse(stored) as CommittedChatInput[];
    }
  } catch {}

  function sourceIdempotencyKey(message: unknown): unknown {
    if (!isRecord(message) || message.role !== "user") {
      return undefined;
    }
    const metadata = isRecord(message["__openclaw"]) ? message["__openclaw"] : undefined;
    return metadata?.idempotencyKey ?? message.idempotencyKey;
  }

  function messageSequence(message: unknown): number {
    const metadata =
      isRecord(message) && isRecord(message["__openclaw"]) ? message["__openclaw"] : null;
    return typeof metadata?.seq === "number" && Number.isSafeInteger(metadata.seq)
      ? metadata.seq
      : 0;
  }

  function chatHistoryMessages(key: string): unknown[] {
    const row = sessions.read(key);
    const messages = [
      ...(scenario.sessionTranscripts[row.key]?.messages ?? scenario.historyMessages),
    ];
    if (historyMessagesOverridden && !scenario.sessionTranscripts[row.key]) {
      return messages;
    }
    for (const source of committedChatInputs.filter((entry) => entry.sessionId === row.sessionId)) {
      if (messages.some((message) => sourceIdempotencyKey(message) === `${source.runId}:user`)) {
        continue;
      }
      const next = messages.findIndex(
        (message) => messageSequence(message) > source.message["__openclaw"].seq,
      );
      messages.splice(next < 0 ? messages.length : next, 0, source.message);
    }
    return messages;
  }

  function commitDefaultChatInput(params: unknown): CommittedChatInput | undefined {
    if (
      !isRecord(params) ||
      typeof params.idempotencyKey !== "string" ||
      typeof params.message !== "string" ||
      (!params.intent && params.message.trimStart().startsWith("/"))
    ) {
      return undefined;
    }
    const row = sessions.read(
      typeof params.sessionKey === "string" ? params.sessionKey : scenario.sessionKey,
    );
    const existing = committedChatInputs.find(
      (entry) => entry.sessionId === row.sessionId && entry.runId === params.idempotencyKey,
    );
    if (existing) {
      return existing;
    }
    const sequence =
      Math.max(
        0,
        ...chatHistoryMessages(row.key).map(messageSequence),
        ...committedChatInputs
          .filter((source) => source.sessionId === row.sessionId)
          .map((source) => source.message["__openclaw"].seq),
      ) + 1;
    const media = createAttachmentFacts(params.attachments);
    const source: CommittedChatInput = {
      sessionId: String(row.sessionId),
      runId: params.idempotencyKey,
      message: {
        role: "user",
        content: params.message,
        timestamp: Date.now(),
        idempotencyKey: `${params.idempotencyKey}:user`,
        __openclaw: {
          id: `mock-user:${params.idempotencyKey}`,
          seq: sequence,
          ...(media.length ? { media } : {}),
          ...(Array.isArray(params.mentions) ? { humanMentions: params.mentions } : {}),
          ...(typeof params.replyToId === "string" ? { replyToId: params.replyToId } : {}),
        },
      },
    };
    committedChatInputs.push(source);
    if (media.length || params.queueMode === "followup" || params.queueMode === "collect") {
      window.queueMicrotask(() => {
        const currentSession = sessions.read(row.key);
        if (currentSession.sessionId !== source.sessionId) {
          return;
        }
        emitGatewayEvent(MockWebSocket.latest, "session.message", {
          sessionKey: row.key,
          sessionId: currentSession.sessionId,
          status: currentSession.status,
          hasActiveRun: currentSession.hasActiveRun,
          activeRunIds: currentSession.activeRunIds,
          session: currentSession,
          clientRunId: source.runId,
          messageId: source.message["__openclaw"].id,
          messageSeq: source.message["__openclaw"].seq,
          message: source.message,
        });
      });
    }
    try {
      window.sessionStorage.setItem(chatInputsStorageKey, JSON.stringify(committedChatInputs));
    } catch {}
    return source;
  }

  type WaitingChatInput = {
    sessionKey: string;
    runId: string;
    params: Record<string, unknown>;
    acceptedAt: number;
    paused?: true;
  };
  let waitingChatInputs: WaitingChatInput[] = [];
  const queuedSessionKeys = new Set<string>();

  function emitChatInputChange(sessionKey: string, reason: string): void {
    window.queueMicrotask(() => {
      const session = sessions.read(sessionKey);
      emitGatewayEvent(MockWebSocket.latest, "sessions.changed", {
        ...session,
        sessionKey,
        reason,
        ts: Date.now(),
        session,
      });
    });
  }

  function holdChatInput(params: unknown): boolean {
    if (
      !isRecord(params) ||
      typeof params.idempotencyKey !== "string" ||
      (params.queueMode !== "followup" && params.queueMode !== "collect")
    ) {
      return false;
    }
    const runId = params.idempotencyKey;
    if (waitingChatInputs.some((waiting) => waiting.runId === runId)) {
      return true;
    }
    const replaced = waitingChatInputs.find((waiting) => waiting.runId === params.replacesQueued);
    if (replaced) {
      Object.assign(replaced, { runId, params });
      emitChatInputChange(replaced.sessionKey, "agent.input.queued");
      return true;
    }
    const row = sessions.read(
      typeof params.sessionKey === "string" ? params.sessionKey : scenario.sessionKey,
    );
    if (
      !row.hasActiveRun ||
      (Array.isArray(row.activeRunIds) && row.activeRunIds.includes(runId)) ||
      committedChatInputs.some((waiting) => waiting.runId === runId)
    ) {
      return false;
    }
    waitingChatInputs.push({ sessionKey: row.key, runId, params, acceptedAt: Date.now() });
    queuedSessionKeys.add(row.key);
    emitChatInputChange(row.key, "agent.input.queued");
    return true;
  }

  function startWaitingChatInput(key: string): void {
    const row = sessions.read(key);
    const next = waitingChatInputs.find(
      (waiting) => waiting.sessionKey === row.key && !waiting.paused,
    );
    if (!next || row.hasActiveRun) {
      return;
    }
    waitingChatInputs = waitingChatInputs.filter((waiting) => waiting !== next);
    commitDefaultChatInput(next.params);
    sessions.trackRun(row.key, next.runId, "running");
    emitChatInputChange(row.key, "agent.run.started");
  }

  function pendingChatInputs(sessionKey: string) {
    const held = waitingChatInputs.filter((waiting) => waiting.sessionKey === sessionKey);
    return {
      total: held.length,
      queuedCount: held.length,
      items: held.map(({ runId, params, acceptedAt, paused }, order) => ({
        id: `mock-input:${runId}`,
        runId,
        acceptedAt,
        state: "queued",
        queued: true,
        order,
        paused,
        message: {
          role: "user",
          content: params.message,
          timestamp: acceptedAt,
          __openclaw: { id: `pending:mock-input:${runId}`, idempotencyKey: `${runId}:user` },
        },
      })),
    };
  }

  function pauseWaitingChatInputs(params: unknown): void {
    if (!isRecord(params) || params.pauseQueued !== true || typeof params.key !== "string") {
      return;
    }
    const { key, activeRunIds } = sessions.read(params.key);
    if (
      typeof params.runId === "string" &&
      !(Array.isArray(activeRunIds) && activeRunIds.includes(params.runId))
    ) {
      return;
    }
    for (const waiting of waitingChatInputs) {
      if (waiting.sessionKey === key) {
        waiting.paused = true;
      }
    }
    emitChatInputChange(key, "agent.input.settled");
  }

  function commitQueueRequest(method: string, params: unknown, response: unknown): unknown {
    if (!isRecord(params)) {
      return response;
    }
    if (method === "chat.steerNow" && params.retryQueued === true) {
      const waiting = waitingChatInputs.find(({ runId }) => runId === params.runId);
      if (!waiting) {
        return response;
      }
      waitingChatInputs = waitingChatInputs.filter((candidate) => candidate !== waiting);
      commitDefaultChatInput(waiting.params);
      emitChatInputChange(waiting.sessionKey, "agent.input.settled");
      return { status: "accepted" };
    }
    if (method === "chat.abort") {
      const waiting = waitingChatInputs.find(({ runId }) => runId === params.runId);
      if (!waiting) {
        return response;
      }
      waitingChatInputs = waitingChatInputs.filter((candidate) => candidate !== waiting);
      emitChatInputChange(waiting.sessionKey, "agent.input.settled");
      return { ok: true, aborted: true, runIds: [] };
    }
    const key = typeof params.key === "string" ? sessions.read(params.key).key : undefined;
    if (method === "sessions.abort" && key && params.pauseQueued === true && isRecord(response)) {
      if (waitingChatInputs.some((waiting) => waiting.runId === params.runId)) {
        return { ...response, status: "no-active-run", abortedRunId: null, queuePaused: false };
      }
      return {
        ...response,
        queuePaused: waitingChatInputs.some(
          (waiting) => waiting.sessionKey === key && waiting.paused,
        ),
      };
    }
    if (method === "sessions.patch" && key) {
      if (Array.isArray(params.queueOrder)) {
        const order = params.queueOrder;
        const place = (waiting: WaitingChatInput) => {
          const index = order.indexOf(waiting.runId);
          return index < 0 ? order.length : index;
        };
        waitingChatInputs = waitingChatInputs.toSorted((left, right) => place(left) - place(right));
        emitChatInputChange(key, "patch");
      }
      if (params.queuePausedAt === null) {
        for (const waiting of waitingChatInputs) {
          if (waiting.sessionKey === key) {
            delete waiting.paused;
          }
        }
        window.queueMicrotask(() => startWaitingChatInput(key));
      }
    }
    return response;
  }

  function recordSessionsPatchMany(params: unknown, response: unknown): unknown {
    if (!isRecord(params) || !Array.isArray(params.targets) || !isRecord(params.patch)) {
      return response;
    }
    const patch = params.patch;
    const outcomes =
      isRecord(response) && Array.isArray(response.outcomes) ? response.outcomes : null;
    return {
      ...(isRecord(response) ? response : {}),
      outcomes: params.targets.map((target, index) => {
        if (!isRecord(target) || typeof target.key !== "string") {
          return outcomes?.[index];
        }
        const outcome = outcomes?.[index];
        if (outcomes && (!isRecord(outcome) || outcome.ok !== true)) {
          return outcome;
        }
        const result = sessions.patch(target.key, patch);
        return (
          outcome ?? {
            key: target.key,
            ...(typeof target.agentId === "string" ? { agentId: target.agentId } : {}),
            ...("__mockError" in result
              ? { ok: false, error: result["__mockError"] }
              : { ok: true }),
          }
        );
      }),
    };
  }

  const presence = createPresence(scenario, isRecord);
  const reactionFixtures = createReactions(
    {
      sessionKey: scenario.sessionKey,
      defaultAgentId: scenario.defaultAgentId,
      sessionReactions: scenario.sessionReactions,
      sessions,
      actor: presence.actor,
      emit: (payload) => emitGatewayEvent(MockWebSocket.latest, "session.reaction", payload),
    },
    isRecord,
  );

  const configMethods = new Set(["config.get", "config.set", "config.apply", "config.patch"]);
  const defaultRejection = { code: "INVALID_REQUEST", message: "mock Gateway rejected request" };

  function fixtureRejected(response: unknown) {
    return isRecord(response) && (Boolean(response["__mockError"]) || response.ok === false);
  }

  function configReplySnapshot(method: string, payload: unknown) {
    const error = isRecord(payload) ? payload["__mockError"] : null;
    if (!isRecord(error)) {
      return payload;
    }
    const details = error.details;
    return method !== "config.get" &&
      error.code === "UNAVAILABLE" &&
      isRecord(details) &&
      details.publication !== "partial" &&
      details.publication !== "complete" &&
      isRecord(details.persistedConfig) &&
      isRecord(details.persistedConfig.config) &&
      configHash(details.persistedConfig)
      ? details.persistedConfig
      : null;
  }

  function commitFixtureResponse(
    method: string,
    params: unknown,
    inputResponse: unknown,
    socket?: MockWebSocket,
    preferenceScope: ControlUiMockPreferenceScope | null = socket?.preferenceScope ?? null,
  ): unknown {
    if (fixtureRejected(inputResponse)) {
      if (
        isRecord(inputResponse) &&
        inputResponse.ok === false &&
        !isRecord(inputResponse["__mockError"]) &&
        configMethods.has(method)
      ) {
        return {
          __mockError: isRecord(inputResponse.error) ? inputResponse.error : defaultRejection,
        };
      }
      return inputResponse;
    }
    const response = commitQueueRequest(
      method,
      params,
      socket
        ? preferenceFixtures.commit(socket, preferenceScope, method, params, inputResponse)
        : inputResponse,
    );
    if (method === "session.reactions.set" && isRecord(params)) {
      return reactionFixtures.set(params);
    }
    if (
      method === "sessions.search" &&
      isRecord(params) &&
      isRecord(params.scope) &&
      isRecord(response)
    ) {
      return responseFixtures.search(params, response);
    }
    if (
      method === "chat.send" &&
      isRecord(params) &&
      typeof params.sessionKey === "string" &&
      isRecord(response) &&
      response.status === "started" &&
      typeof response.runId === "string" &&
      !holdChatInput(params)
    ) {
      sessions.trackRun(params.sessionKey, response.runId, "running");
    }
    const abortReceipt = sessions.commitAbort(method, params, response);
    if (abortReceipt) {
      return abortReceipt;
    }
    if (
      method === "sessions.catalog.startTerminal" &&
      isRecord(response) &&
      typeof response.sessionId === "string" &&
      typeof response.agentId === "string" &&
      typeof response.shell === "string" &&
      typeof response.cwd === "string" &&
      typeof response.confined === "boolean"
    ) {
      terminalSessions.set(response.sessionId, {
        sessionId: response.sessionId,
        agentId: response.agentId,
        shell: response.shell,
        cwd: response.cwd,
        confined: response.confined,
        attached: true,
        owner: "conn",
        createdAtMs: Date.now(),
        buffer: "",
        seq: 0,
      });
    }
    if (isRecord(params) && typeof params.id === "string") {
      const kind =
        method === "approval.resolve"
          ? params.kind === "system-agent"
            ? "openclaw"
            : params.kind
          : /^(exec|plugin)\.approval\.resolve$/u.exec(method)?.[1];
      if (typeof kind === "string") {
        pendingApprovals.get(`${kind}.approval.list`)?.delete(params.id);
      }
    }
    if (
      (method === "chat.history" || method === "chat.startup") &&
      isRecord(params) &&
      isRecord(response) &&
      !hasOwn(response, "pendingInputs")
    ) {
      const { key } = sessions.read(
        typeof params.sessionKey === "string" ? params.sessionKey : scenario.sessionKey,
      );
      if (queuedSessionKeys.has(key)) {
        response.pendingInputs = pendingChatInputs(key);
      }
    }
    if (
      (method === "chat.history" || method === "chat.startup") &&
      isRecord(params) &&
      Array.isArray(params.inputRunIds) &&
      isRecord(response) &&
      !hasOwn(response, "inputReceipts")
    ) {
      const info = isRecord(response.sessionInfo) ? response.sessionInfo : undefined;
      const sessionId = info?.sessionId ?? response.sessionId;
      const inputRunIds = params.inputRunIds;
      return {
        ...response,
        inputReceipts: committedChatInputs
          .filter((source) => source.sessionId === sessionId && inputRunIds.includes(source.runId))
          .map((source): Record<string, unknown> => ({
            runId: source.runId,
            state: "consumed",
            consumedByEventId: source.message["__openclaw"].id,
          }))
          .concat(
            waitingChatInputs
              .filter((waiting) => inputRunIds.includes(waiting.runId))
              .map(({ runId }) => ({ runId, state: "pending", queued: true })),
          ),
      };
    }
    if (method === "sessions.patch" && isRecord(params) && typeof params.key === "string") {
      if (
        typeof params.expectedSessionId === "string" &&
        sessions.read(params.key).sessionId !== params.expectedSessionId
      ) {
        return {
          __mockError: {
            code: "INVALID_REQUEST",
            message: "session identity changed; refresh and retry",
          },
        };
      }
      const result = sessions.patch(params.key, params);
      return "__mockError" in result || (isRecord(response) && Object.keys(response).length === 0)
        ? result
        : response;
    }
    if (method === "sessions.patchMany") {
      return recordSessionsPatchMany(params, response);
    }
    sessions.materializeResponse(method, params, response);
    return response;
  }

  function emitGatewayEvent(socket: MockWebSocket | null, event: string, payload: unknown): void {
    if (event === "session.reaction") {
      reactionFixtures.applyEvent(payload);
    }
    if (
      event === "chat" &&
      isRecord(payload) &&
      typeof payload.sessionKey === "string" &&
      typeof payload.runId === "string"
    ) {
      const status =
        payload.state === "final"
          ? "done"
          : payload.state === "error"
            ? "failed"
            : payload.state === "aborted"
              ? "killed"
              : undefined;
      if (status) {
        sessions.trackRun(
          payload.sessionKey,
          payload.runId,
          status,
          typeof payload.errorMessage === "string" ? payload.errorMessage : undefined,
        );
      }
    }
    const approval = /^(exec|plugin|openclaw)\.approval\.(requested|resolved)$/u.exec(event);
    if (approval && isRecord(payload) && typeof payload.id === "string") {
      const method = `${approval[1]}.approval.list`;
      const queue = pendingApprovals.get(method) ?? new Map<string, Record<string, unknown>>();
      if (approval[2] === "requested") {
        queue.set(payload.id, payload);
      } else {
        queue.delete(payload.id);
      }
      pendingApprovals.set(method, queue);
    }
    if (socket && !socket.sessionMessageSubscriptions.allows(event, payload)) {
      return;
    }
    socket?.deliver(presence.eventFrame(socket.sessionMessageSubscriptions, event, payload, ++seq));
    if (
      event === "chat" &&
      isRecord(payload) &&
      typeof payload.sessionKey === "string" &&
      (payload.state === "final" || payload.state === "error" || payload.state === "aborted")
    ) {
      startWaitingChatInput(payload.sessionKey);
    }
  }

  function stopRepeatingSessionEvents(): void {
    if (sessionMessageEventTimer !== null) {
      window.clearInterval(sessionMessageEventTimer);
      sessionMessageEventTimer = null;
    }
  }

  function emitRepeatingSessionEvent(): void {
    const events = scenario.repeatingSessionEvents.events;
    const event = events[sessionMessageEventIndex % events.length];
    sessionMessageEventIndex += 1;
    if (
      !event ||
      !MockWebSocket.latest?.sessionMessageSubscriptions.hasSubscription(event.payload)
    ) {
      return;
    }
    emitGatewayEvent(MockWebSocket.latest, event.event, event.payload);
  }

  function startRepeatingSessionEvents(): void {
    if (sessionMessageEventTimer !== null || scenario.repeatingSessionEvents.events.length === 0) {
      return;
    }
    emitRepeatingSessionEvent();
    const intervalMs = Math.max(250, scenario.repeatingSessionEvents.intervalMs ?? 3_000);
    sessionMessageEventTimer = window.setInterval(emitRepeatingSessionEvent, intervalMs);
  }

  function parseMockConfig(raw: string | null, fallback: unknown): unknown {
    if (raw === null) {
      return fallback;
    }
    try {
      return parseJson5(raw);
    } catch {
      return fallback;
    }
  }

  function configHash(value: unknown) {
    return isRecord(value) && typeof value.hash === "string" && value.hash ? value.hash : null;
  }

  function readMockSnapshot(value: unknown, allowParsed = false): MockConfigSnapshot | null {
    if (!isRecord(value)) {
      return null;
    }
    const raw =
      typeof value.raw === "string" ||
      (value.raw === null && (allowParsed || value.valid === false))
        ? value.raw
        : allowParsed && isRecord(value.config)
          ? JSON.stringify(authoredConfig(value))
          : undefined;
    if (raw === undefined) {
      return null;
    }
    const hash = configHash(value) ?? "mock-config-hash-0";
    const revision =
      value.configRevisionHash === null || typeof value.configRevisionHash === "string"
        ? value.configRevisionHash
        : hash;
    const snapshot: MockConfigSnapshot = {
      ...value,
      raw,
      config: value.config ?? parseMockConfig(raw, value.config),
      hash,
      configRevisionHash: revision,
      appliedConfigHash:
        value.appliedConfigHash === null || typeof value.appliedConfigHash === "string"
          ? value.appliedConfigHash
          : revision,
    };
    if (!isRecord(value.sourceConfig) && !isRecord(value.resolved)) {
      const source = mockConfigSource(snapshot);
      if (isRecord(source) && !preferenceFixtures.sameValue(source, snapshot.config)) {
        snapshot.sourceConfig = source;
      }
    }
    return snapshot;
  }

  function patchPreferences(params: unknown) {
    if (
      !isRecord(params) ||
      typeof params.raw !== "string" ||
      hasOwn(params, "baseHash") ||
      params.response === "summary"
    ) {
      return undefined;
    }
    const patch = parseMockConfig(params.raw, null);
    if (
      !isRecord(patch) ||
      Object.keys(patch).length !== 1 ||
      !isRecord(patch.ui) ||
      Object.keys(patch.ui).length !== 1 ||
      !isRecord(patch.ui.prefs)
    ) {
      return undefined;
    }
    const seed =
      configState ??
      (hasOwn(scenario.methodResponses, "config.get")
        ? configFixture
        : { config: {}, valid: true, issues: [] });
    if (isRecord(seed) && seed.valid === false) {
      return {
        __mockError: { code: "INVALID_REQUEST", message: "Fix invalid config before patching" },
      };
    }
    const snapshot = configState ?? readMockSnapshot(seed, true);
    if (!snapshot) {
      return undefined;
    }
    const source = mockConfigSource(snapshot);
    if (!isRecord(source)) {
      return undefined;
    }
    const before = isRecord(source.ui) && isRecord(source.ui.prefs) ? source.ui.prefs : {};
    const changes = Object.entries(patch.ui.prefs).filter(([key, value]) =>
      value === null ? hasOwn(before, key) : !preferenceFixtures.sameValue(before[key], value),
    );
    if (changes.length === 0) {
      if (!configHash(seed)) {
        persistMockConfig(snapshot);
      }
      return { ok: true, noop: true, changedPaths: [], config: snapshot.config };
    }
    function updatePreferences(target: Record<string, unknown>) {
      const ui = isRecord(target.ui) ? target.ui : {};
      const prefs = { ...(isRecord(ui.prefs) ? ui.prefs : {}), ...Object.fromEntries(changes) };
      for (const [key, value] of changes) {
        if (value === null) {
          delete prefs[key];
        }
      }
      return { ...target, ui: { ...ui, prefs } };
    }
    const config = updatePreferences(source);
    const authored = authoredConfig(snapshot);
    const parsed = updatePreferences(isRecord(authored) ? authored : {});
    const raw = snapshot.raw === null && snapshot.exists !== false ? null : JSON.stringify(parsed);
    const { hash } = writeMockConfig(snapshot, "config.patch", config, raw, authored, parsed);
    return { ok: true, config, hash };
  }

  function buildResponse(method: string, params: unknown): unknown {
    const pending = responseFixtures.startupPending(method);
    if (pending) {
      return pending;
    }
    if (method === "config.set" || method === "config.apply") {
      const snapshot = configState ?? fullSaveFixture(configFixture);
      if (snapshot) {
        const scripted = rawFileOnLoad ? undefined : responseFixtures.select(method, params);
        if (scripted?.found) {
          return scripted.value;
        }
        const baseHash = isRecord(params) ? params.baseHash : undefined;
        if (baseHash !== snapshot.hash) {
          return {
            __mockError: {
              code: "INVALID_REQUEST",
              message: "config changed since last load; re-run config.get and retry",
            },
          };
        }
        const configured = scripted ?? responseFixtures.select(method, params);
        if (fixtureRejected(configured.value)) {
          return configured.value;
        }
        const raw = isRecord(params) ? params.raw : undefined;
        const parsed = typeof raw === "string" ? parseMockConfig(raw, null) : null;
        if (typeof raw !== "string" || !isRecord(parsed)) {
          return {
            __mockError: { code: "INVALID_REQUEST", message: "Expected a config object in raw" },
          };
        }
        const previous = authoredConfig(snapshot);
        const projected =
          snapshot.valid !== false && isRecord(previous)
            ? withFixtureDefaults(previous, parsed, mockConfigSource(snapshot))
            : parsed;
        const config = isRecord(projected) ? projected : parsed;
        const saved = writeMockConfig(snapshot, method, config, raw, previous, parsed);
        return {
          ...(isRecord(configured.value) ? configured.value : {}),
          ok: true,
          path: saved.path,
          hash: saved.hash,
          config,
        };
      }
    }
    const configured = responseFixtures.selectEntry(method, params);
    if (method === "config.get") {
      const view = configured.value;
      if (fixtureRejected(view) || isLimitedView(view)) {
        return view;
      }
      const scripted = isConfigScript(scenario.methodResponses[method]);
      if (scripted && configState && !configHash(view)) {
        return configState;
      }
      if (scripted && !configured.found && !rawFileOnLoad) {
        return {};
      }
      const selectedFile =
        scripted &&
        (configured.found || !sameConfigFile(rawFileOnLoad, configFixture)) &&
        selectConfigFixture(configured.found ? view : rawFileOnLoad, configured.scriptIndex);
      const literalFile = configScriptOnLoad && configured.found && selectedFile;
      const scriptedFile = scripted && (!rawFileOnLoad || literalFile);
      const snapshot = configState ?? (scriptedFile ? null : readMockSnapshot(configFixture));
      if (scriptedFile || snapshot || rawFileOnLoad || hasFileContents(configFixture)) {
        const file = snapshot ?? configFixture;
        if (
          isRecord(view) &&
          view.raw === null &&
          isRecord(file) &&
          isConfigStatusFor(view, file)
        ) {
          return { ...file, raw: null };
        }
        return file;
      }
    }
    if (!configured.found && method === "approval.resolve" && isRecord(params)) {
      const denied = params.decision === "deny";
      return {
        applied: true,
        approval: {
          id: params.id,
          urlPath: `/approve/${String(params.id)}`,
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          resolvedAtMs: Date.now(),
          presentation: {
            kind: "exec",
            commandText: "mock command",
            allowedDecisions: ["allow-once", "allow-always", "deny"],
          },
          status: denied ? "denied" : "allowed",
          decision: params.decision,
          reason: "user",
        },
      };
    }
    if (configured.found) {
      const configuredValue = responseFixtures.applyAgentModel(method, configured.value);
      return method === "sessions.list"
        ? sessions.listResponse(configuredValue, params, {
            renames: groupsState.renames,
            archiveFiltering: scenario.sessionArchiveFiltering,
          })
        : configuredValue;
    }
    const sessionResponse = sessions.readResponse(method, params, scenario);
    if (sessionResponse !== undefined) {
      return sessionResponse;
    }
    switch (method) {
      case "config.patch":
        return patchPreferences(params) ?? {};
      case "users.prefs.get":
      case "users.prefs.set":
        return preferenceFixtures.usesDefault(method) ? { status: "ok" } : {};
      case "session.reactions.list":
        return reactionFixtures.list(params);
      case "session.reactions.set":
        return {};
      case "exec.approval.list":
      case "plugin.approval.list":
      case "openclaw.approval.list":
        return [...(pendingApprovals.get(method)?.values() ?? [])].filter(
          (approval) =>
            typeof approval.expiresAtMs === "number" && approval.expiresAtMs > Date.now(),
        );
      case "connect": {
        const auth = isRecord(params) && isRecord(params.auth) ? params.auth : null;
        const connectedDeviceToken =
          auth && typeof auth.deviceToken === "string" ? auth.deviceToken : scenario.deviceToken;
        return {
          ...(scenario.omitConnectHelloAuth
            ? {}
            : {
                auth: {
                  deviceToken: connectedDeviceToken ?? undefined,
                  method: scenario.authMethod,
                  recoveryMigrationAllowed: true as const,
                  recoveryScope: "e2e-recovery-scope",
                  role: "operator",
                  scopes: scenario.operatorScopes,
                  ...scenario.operatorRolePolicy,
                },
              }),
          features: {
            capabilities: scenario.featureCapabilities,
            events: scenario.featureEvents,
            ...(scenario.omitFeatureMethods ? {} : { methods: scenario.featureMethods }),
          },
          ...scenario.controlUiPluginHello,
          protocol: protocolVersion,
          server: {
            buildId: serverBuildId,
            bootId: gatewayBootId,
            controlUiBuildSource: scenario.controlUiBuildSource,
            connId: "control-ui-e2e",
            ...scenario.serverRelease,
          },
          policy: {
            maxPayload: scenario.maxPayload,
            maxBufferedBytes: 1_048_576,
            tickIntervalMs: 30_000,
            attachments: {
              maxBytes: scenario.attachmentMaxBytes,
              maxImageBytes: Math.min(scenario.attachmentMaxBytes, 5 * 1024 * 1024),
            },
            allowedSessionVisibilities: scenario.allowedSessionVisibilities,
            hasMultipleSessionSharingIdentities: scenario.hasMultipleSessionSharingIdentities,
          },
          snapshot: {
            ...(scenario.authMode ? { authMode: scenario.authMode } : {}),
            suspension: { phase: scenario.gatewaySuspensionPhase },
            ...presence.snapshot(params),
            ...(scenario.updateAvailable ? { updateAvailable: scenario.updateAvailable } : {}),
            ...(scenario.updateSchedule ? { updateSchedule: scenario.updateSchedule } : {}),
            sessionDefaults: {
              defaultAgentId: scenario.defaultAgentId,
              mainKey: "main",
              mainSessionKey: scenario.mainSessionKey,
              modelConfigured: Boolean(scenario.agentModel),
              scope: scenario.sessionScope,
            },
          },
          type: "hello-ok",
        };
      }
      case "sessions.github.options":
        return {
          personal: scenario.presenceUsers.some((user) => user.self)
            ? {
                state: "disconnected",
                generation: null,
                account: null,
                accessExpiresAtMs: null,
                refreshState: "not_applicable",
                pending: null,
              }
            : null,
          shared: { source: "system-configured", accountId: 1, login: "system-bot" },
          pendingPersonal: null,
        };
      case "users.listAuthLinks":
        return { links: [] };
      case "users.listModelAccounts":
        return {
          profileId:
            isRecord(params) && typeof params.profileId === "string"
              ? params.profileId
              : (scenario.presenceUsers.find((user) => user.self)?.id ?? "profile-1"),
          accounts: [],
          links: [],
        };
      case "users.list":
        return { profiles: [] };
      case "users.github.status":
      case "tools.github.status": {
        const system = {
          source: "system-detected",
          credentialKind: "native",
          credentialState: "unavailable",
          account: null,
          gitAuthor: { name: null, email: null },
          evidence: "none",
          accessExpiresAtMs: null,
          refreshState: "not_applicable",
          oauthScopes: [],
          repositoryGrants: "unknown",
        };
        if (method === "users.github.status") {
          return scenario.presenceUsers.some((user) => user.self)
            ? {
                personal: {
                  state: "disconnected",
                  generation: null,
                  account: null,
                  accessExpiresAtMs: null,
                  refreshState: "not_applicable",
                  pending: null,
                },
                system,
              }
            : {
                __mockError: {
                  code: "FORBIDDEN",
                  message:
                    "My GitHub requires a verified durable user profile; sign in and try again.",
                },
              };
        }
        const selectedScope =
          isRecord(params) && params.selectedScope === "agent" ? "agent" : "system";
        return {
          agentId: isRecord(params) ? params.agentId : scenario.defaultAgentId,
          selectedScope,
          selected: {
            scope: selectedScope,
            configured: false,
            identity: selectedScope === "system" ? system : null,
          },
          effective: system,
        };
      }
      case "users.github.authorize.cancel":
      case "tools.github.authorize.cancel":
        return { cancelled: true };
      case "users.github.disconnect":
        return { disconnected: true };
      case "agent.identity.get":
        return {
          agentId: scenario.assistantAgentId,
          avatar: scenario.assistantAvatar,
          avatarStatus: scenario.assistantAvatarStatus,
          name: scenario.assistantName,
        };
      case "agents.list":
        return responseFixtures.applySessionPlacement(params, {
          agents: [
            {
              id: scenario.defaultAgentId,
              identity: { name: scenario.assistantName, avatar: scenario.assistantAvatar },
              ...(scenario.agentModel ? { model: { primary: scenario.agentModel } } : {}),
              name: scenario.assistantName,
              ...(scenario.workspace ? { workspace: scenario.workspace } : {}),
              workspaceGit: scenario.workspaceGit,
            },
          ],
          defaultId: scenario.defaultAgentId,
          mainKey: "main",
          scope: scenario.sessionScope,
        });
      case "agents.files.list":
        return {
          agentId:
            isRecord(params) && typeof params.agentId === "string"
              ? params.agentId
              : scenario.defaultAgentId,
          files: [],
          workspace: "",
        };
      case "agents.files.get":
        return null;
      case "sessions.files.list":
        return {
          browser: {
            entries: [],
            path: "",
          },
          files: [],
          root: "",
          sessionKey:
            isRecord(params) && typeof params.sessionKey === "string" ? params.sessionKey : "main",
        };
      case "sessions.files.get":
        return null;
      case "artifacts.list":
        return { artifacts: [] };
      case "artifacts.download":
        return null;
      case "chat.history":
      case "chat.startup": {
        const resolution =
          method === "chat.startup" && isRecord(params) && typeof params.shortId === "string"
            ? sessions.resolve(params)
            : undefined;
        if (resolution && !resolution.ok) {
          return { resolution, messages: [] };
        }
        const key = resolution?.ok
          ? resolution.key
          : isRecord(params) && typeof params.sessionKey === "string"
            ? params.sessionKey
            : scenario.sessionKey;
        const row = sessions.read(key);
        const info = sessions.sessionInfo(key);
        const override =
          !hasCanonicalSessionsOverride && row.key === sessions.read(scenario.sessionKey).key
            ? scenario.sessionInfo
            : null;
        const transcript = {
          ...(scenario.inFlightRun ? { inFlightRun: scenario.inFlightRun } : {}),
          ...scenario.sessionTranscripts[row.key],
        };
        const transcriptRun = transcript.inFlightRun;
        const inFlightRun =
          transcriptRun &&
          Array.isArray(row.activeRunIds) &&
          !row.activeRunIds.includes(transcriptRun.runId)
            ? null
            : transcriptRun;
        return {
          ...(resolution ? { resolution } : {}),
          sessionId: row.sessionId,
          ...(info || override
            ? { sessionInfo: sessions.list([{ ...info, ...override }])[0] }
            : {}),
          thinkingLevel: null,
          ...transcript,
          ...(transcriptRun ? { inFlightRun } : {}),
          messages: chatHistoryMessages(row.key),
          ...(method === "chat.startup"
            ? {
                metadata: { models: scenario.models },
                ...responseFixtures.historyTranscript(),
              }
            : {}),
        };
      }
      case "chat.metadata":
        return {
          commands: [],
          models: scenario.models,
        };
      case "talk.catalog":
        return {
          modes: [],
          transports: [],
          brains: [],
          speech: { providers: [] },
          transcription: { providers: [] },
          realtime: { ready: true, providers: [] },
        };
      case "chat.send": {
        const source = holdChatInput(params) ? undefined : commitDefaultChatInput(params);
        return {
          runId:
            isRecord(params) && typeof params.idempotencyKey === "string"
              ? params.idempotencyKey
              : "control-ui-e2e-run",
          status: "started",
          ...(source &&
          (!isRecord(params) ||
            !Array.isArray(params.attachments) ||
            params.attachments.length === 0)
            ? {
                messageId: source.message["__openclaw"].id,
                messageSeq: source.message["__openclaw"].seq,
              }
            : {}),
        };
      }
      case "sessions.abort": {
        const key =
          isRecord(params) && typeof params.key === "string" ? params.key : scenario.sessionKey;
        const row = sessions.read(key);
        const abortedRunId =
          isRecord(params) && typeof params.runId === "string"
            ? params.runId
            : Array.isArray(row.activeRunIds)
              ? (row.activeRunIds[0] ?? null)
              : null;
        return {
          ok: true,
          status:
            abortedRunId || row.hasActiveRun || row.hasActiveSubagentRun
              ? "aborted"
              : "no-active-run",
          abortedRunId,
        };
      }
      case "chat.abort":
        return { aborted: true };
      case "skills.workshop.list":
        return { agentId: "main", mode: "auto", root: "/tmp/workshop", skills: [], archived: [] };
      case "skills.workshop.changes":
        return { changes: [] };
      case "skills.status":
        return {
          workspaceDir: "/tmp/control-ui-mock/workspace",
          managedSkillsDir: "/tmp/control-ui-mock/skills",
          skills: [],
        };
      case "skills.library.list":
        return {
          entries: [],
          profileId: null,
          multipleProfiles: false,
          defaultTarget: "workspace",
          canManageWorkspace: true,
          defaultSelectionLimit: 64,
          ...(isRecord(params) && typeof params.sessionKey === "string"
            ? { session: { sessionKey: params.sessionKey, selections: [], attachable: [] } }
            : {}),
        };
      case "commands.list":
        return { commands: [] };
      case "plugins.list":
        return { plugins: [] };
      case "migrations.memory.plan":
        return {
          agentId:
            isRecord(params) && typeof params.agentId === "string"
              ? params.agentId
              : scenario.defaultAgentId,
          workspace: scenario.workspace || "/tmp/control-ui-mock/workspace",
          providers: [],
        } satisfies MigrationsMemoryPlanResult;
      case "health":
        return {
          agents: [],
          defaultAgentId: scenario.defaultAgentId,
          durationMs: 0,
          heartbeatSeconds: 0,
          ok: true,
          sessions: { count: 1, path: "", recent: [] },
          ts: Date.now(),
        };
      case "models.authStatus":
        return { ts: Date.now(), providers: [] };
      case "models.list":
        return { models: scenario.models };
      case "sessions.create": {
        const agentId =
          isRecord(params) && typeof params.agentId === "string"
            ? params.agentId
            : scenario.defaultAgentId;
        const requestedKey =
          isRecord(params) && typeof params.key === "string" ? params.key.trim() : "";
        const response = {
          key: requestedKey || `agent:${agentId}:mock-created-${sessions.materializedCount() + 1}`,
        };
        return response;
      }
      case "sessions.list":
        return sessions.listResponse(responseFixtures.sessionList(), params, {
          renames: groupsState.renames,
          archiveFiltering: scenario.sessionArchiveFiltering,
        });
      case "sessions.diff": {
        const key =
          isRecord(params) && typeof params.sessionKey === "string"
            ? params.sessionKey
            : scenario.sessionKey;
        return {
          sessionKey: sessions.read(key).key,
          files: [],
          additions: 0,
          deletions: 0,
        } satisfies SessionsDiffResult;
      }
      case "sessions.processes.list": {
        const key =
          isRecord(params) && typeof params.key === "string" ? params.key : scenario.sessionKey;
        const sessionId = sessions.read(key).sessionId;
        if (!sessionId) {
          return {
            __mockError: {
              code: "INVALID_REQUEST",
              message: "Session identity is unavailable; refresh the conversation.",
            },
          };
        }
        return {
          sessionId,
          processes: [],
          truncated: false,
        } satisfies SessionsProcessesListResult;
      }
      case "sessions.search":
        return { results: [] };
      case "sessions.patchMany":
        return {};
      case "sessions.groups.list":
        return groupsPayload();
      case "sessions.groups.defaults":
        return groupDefaultsPayload();
      case "sessions.groups.create": {
        groupsState.names = normalizedGroupNames([
          ...groupsState.names,
          isRecord(params) ? params.name : undefined,
        ]);
        persistGroupsState();
        return { ok: true, ...groupsPayload() };
      }
      case "sessions.groups.put": {
        groupsState.names = normalizedGroupNames(isRecord(params) ? params.names : undefined);
        if (isRecord(params) && Array.isArray(params.sectionOrder)) {
          groupsState.sectionOrder = normalizedGroupNames(params.sectionOrder);
        }
        persistGroupsState();
        return { ok: true, ...groupsPayload() };
      }
      case "sessions.groups.rename": {
        const from = isRecord(params) && typeof params.name === "string" ? params.name.trim() : "";
        const to = isRecord(params) && typeof params.to === "string" ? params.to.trim() : "";
        if (from && to && from !== to) {
          const sourceIndex = groupsState.names.indexOf(from);
          const names = groupsState.names.filter((name) => name !== from);
          if (!names.includes(to)) {
            names.splice(sourceIndex < 0 ? names.length : sourceIndex, 0, to);
          }
          groupsState.names = names;
          if (!groupsState.defaults[to] && groupsState.defaults[from]) {
            groupsState.defaults[to] = groupsState.defaults[from];
          }
          delete groupsState.defaults[from];
          const sourceSectionId = `category:${from}`;
          const targetSectionId = `category:${to}`;
          groupsState.sectionOrder = groupsState.sectionOrder.flatMap((sectionId) => {
            if (sectionId !== sourceSectionId) {
              return [sectionId];
            }
            return groupsState.sectionOrder.includes(targetSectionId) ? [] : [targetSectionId];
          });
          groupsState.renames.push({ from, to });
          persistGroupsState();
        }
        return { ok: true, updatedSessions: 0, ...groupsPayload() };
      }
      case "sessions.groups.update": {
        const name = isRecord(params) && typeof params.name === "string" ? params.name.trim() : "";
        if (name) {
          const cwd = isRecord(params) && typeof params.cwd === "string" ? params.cwd.trim() : "";
          groupsState.defaults[name] = {
            ...(cwd ? { cwd } : {}),
            worktree: isRecord(params) && params.worktree === true,
          };
          persistGroupsState();
        }
        return { ok: true, ...groupDefaultsPayload() };
      }
      case "sessions.groups.delete": {
        const name = isRecord(params) && typeof params.name === "string" ? params.name.trim() : "";
        if (name) {
          groupsState.names = groupsState.names.filter((existing) => existing !== name);
          delete groupsState.defaults[name];
          groupsState.sectionOrder = groupsState.sectionOrder.filter(
            (sectionId) => sectionId !== `category:${name}`,
          );
          groupsState.renames.push({ from: name, to: null });
          persistGroupsState();
        }
        return { ok: true, updatedSessions: 0, ...groupsPayload() };
      }
      case "sessions.subscribe":
        return { subscribed: true };
      case "sessions.messages.subscribe":
        return {
          key: subscriptionRouting.canonicalKey(
            isRecord(params) && typeof params.key === "string" ? params.key : "",
          ),
        };
      case "sessions.messages.unsubscribe":
        return { ok: true };
      case "terminal.open": {
        const sessionId = `control-ui-mock-terminal-${++terminalSessionSequence}`;
        const session: MockTerminalSession = {
          sessionId,
          agentId:
            isRecord(params) && typeof params.agentId === "string"
              ? params.agentId
              : scenario.defaultAgentId,
          shell: "/bin/zsh",
          cwd: scenario.workspace || "/workspace/openclaw",
          confined: false,
          attached: true,
          owner: "conn",
          createdAtMs: Date.now(),
          buffer: "",
          seq: 0,
        };
        terminalSessions.set(sessionId, session);
        return {
          sessionId: session.sessionId,
          agentId: session.agentId,
          shell: session.shell,
          cwd: session.cwd,
          confined: session.confined,
        };
      }
      case "terminal.attach": {
        const sessionId = isRecord(params) ? params.sessionId : undefined;
        const session = typeof sessionId === "string" ? terminalSessions.get(sessionId) : null;
        return session
          ? {
              sessionId: session.sessionId,
              agentId: session.agentId,
              shell: session.shell,
              cwd: session.cwd,
              confined: session.confined,
              buffer: session.buffer,
              seq: session.seq,
            }
          : {};
      }
      case "terminal.list":
        return {
          sessions: [...terminalSessions.values()].map(
            ({ buffer: _buffer, seq: _seq, ...session }) => session,
          ),
        };
      case "terminal.input":
      case "terminal.resize":
        return { ok: true };
      case "terminal.close": {
        const sessionId = isRecord(params) ? params.sessionId : undefined;
        if (typeof sessionId === "string") {
          terminalSessions.delete(sessionId);
        }
        return { ok: true };
      }
      default:
        return {};
    }
  }

  function emitTerminalOutput(
    socket: { deliver: (frame: unknown) => void },
    method: string,
    params: unknown,
    response: unknown,
  ): void {
    let data = "";
    let session: MockTerminalSession | undefined;
    if (
      (method === "terminal.open" || method === "sessions.catalog.startTerminal") &&
      isRecord(response) &&
      typeof response.sessionId === "string"
    ) {
      session = terminalSessions.get(response.sessionId);
      data = "OpenClaw mock terminal\r\nType anything and the mock Gateway will echo it.\r\n$ ";
    } else if (method === "terminal.input" && isRecord(params)) {
      session =
        typeof params.sessionId === "string" ? terminalSessions.get(params.sessionId) : undefined;
      data = typeof params.data === "string" ? params.data : "";
    }
    if (!session || !data) {
      return;
    }
    session.buffer += data;
    session.seq += data.length;
    socket.deliver({
      event: "terminal.data",
      payload: { sessionId: session.sessionId, seq: session.seq, data },
      seq: ++seq,
      type: "event",
    });
  }

  function prepareResponse(
    method: string,
    params: unknown,
    socket: MockWebSocket,
    respond: (response: unknown, deferred?: boolean) => void,
  ): (() => void) | undefined {
    const complete = (response: unknown, deferred = false, defaultResponse = false) => {
      if (
        defaultResponse &&
        method === "sessions.messages.subscribe" &&
        !hasOwn(scenario.methodResponses, method) &&
        subscriptionRouting.completeInitialHistory(
          params,
          response,
          (historyParams, reply) =>
            prepareResponse("chat.startup", historyParams, socket, (history, historyDeferred) =>
              reply(commitFixtureResponse("chat.startup", historyParams, history), historyDeferred),
            )?.(),
          (payload, historyDeferred) => respond(payload, deferred || historyDeferred),
        )
      ) {
        return;
      }
      respond(response, deferred);
    };
    if (deferredRequests.shouldDefer(method, params)) {
      deferredRequests.responses.push({
        isOpen: () => socket.readyState === MockWebSocket.OPEN,
        method,
        params,
        respond: (response, defaultResponse) => complete(response, true, defaultResponse),
      });
      return undefined;
    }
    return () => {
      const handler = requestHandlers.get(method);
      if (handler) {
        handler({
          params,
          respond: complete,
          emit: (event, payload) => emitGatewayEvent(socket, event, payload),
        });
      } else {
        complete(buildResponse(method, params), false, true);
      }
    };
  }

  class MockWebSocket extends EventTarget {
    static readonly CLOSED = 3;
    static readonly CLOSING = 2;
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static latest: MockWebSocket | null = null;

    binaryType: BinaryType = "blob";
    readonly bufferedAmount = 0;
    readonly extensions = "";
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onopen: ((event: Event) => void) | null = null;
    readonly protocol = "";
    readyState = MockWebSocket.CONNECTING;
    readonly url: string;
    preferenceScope: ControlUiMockPreferenceScope | null = null;
    private readonly record: { readonly url: string; socket?: MockWebSocket };
    private tickTimer: number | null = null;
    readonly sessionMessageSubscriptions = subscriptionRouting.createClient({
      isOpen: () => this.readyState === MockWebSocket.OPEN,
      startRepeatingEvents: startRepeatingSessionEvents,
      stopRepeatingEvents: stopRepeatingSessionEvents,
    });

    constructor(url: string | URL) {
      super();
      this.url = String(url);
      this.record = { url: this.url, socket: this };
      const { latest } = MockWebSocket;
      if (latest?.readyState !== MockWebSocket.OPEN || latest.url !== this.url) {
        MockWebSocket.latest = this;
      }
      sockets.push(this.record);
      window.setTimeout(() => {
        this.openConnection();
      }, 0);
    }

    openConnection(): void {
      if (!online || this.readyState !== MockWebSocket.CONNECTING) {
        return;
      }
      this.readyState = MockWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
      this.deliver({
        event: "connect.challenge",
        payload: {
          nonce: "control-ui-e2e-nonce",
          ts: Math.trunc(Date.now()),
          capabilities: scenario.connectCapabilities,
        },
        type: "event",
      });
    }

    override dispatchEvent(event: Event): boolean {
      const dispatched = super.dispatchEvent(event);
      if (event.type === "open") {
        this.onopen?.(event);
      } else if (event.type === "message") {
        this.onmessage?.(event as MessageEvent);
      } else if (event.type === "close") {
        this.onclose?.(event as CloseEvent);
      } else if (event.type === "error") {
        this.onerror?.(event);
      }
      return dispatched;
    }

    close(code = 1000, reason = ""): void {
      if (this.readyState === MockWebSocket.CLOSED) {
        return;
      }
      this.readyState = MockWebSocket.CLOSED;
      if (this.tickTimer !== null) {
        window.clearInterval(this.tickTimer);
        this.tickTimer = null;
      }
      this.sessionMessageSubscriptions.clear();
      stopRepeatingSessionEvents();
      delete this.record.socket;
      this.dispatchEvent(new CloseEvent("close", { code, reason }));
    }

    send(raw: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      const frame = parseFrame(raw);
      if (!frame || frame.type !== "req") {
        return;
      }
      const id = typeof frame.id === "string" ? frame.id : "";
      const method = typeof frame.method === "string" ? frame.method : "";
      if (!id || !method) {
        return;
      }
      requests.push({ id, method, params: frame.params });
      if (method === "connect") {
        MockWebSocket.latest = this;
      }
      if (method === "sessions.abort") {
        pauseWaitingChatInputs(frame.params);
      }
      const preferenceScope = this.preferenceScope;
      const respond = (response: unknown, deferred = false) => {
        const payload = commitFixtureResponse(
          method,
          frame.params,
          response,
          this,
          preferenceScope,
        );
        if (
          this.readyState === MockWebSocket.OPEN &&
          configMethods.has(method) &&
          reserveConfigRevisions(configReplySnapshot(method, payload))
        ) {
          persistMockConfig();
        }
        const mockError = responseFixtures.deliver(
          { id, method, params: frame.params },
          payload,
          this,
          MockWebSocket.OPEN,
        );
        if (!mockError) {
          emitTerminalOutput(this, method, frame.params, payload);
          preferenceFixtures.publish(this, method, frame.params, payload);
        }
        if (deferred) {
          return;
        }
        if (!mockError && method === "connect" && this.readyState === MockWebSocket.OPEN) {
          this.tickTimer = window.setInterval(() => {
            this.deliver({ event: "tick", payload: {}, seq: ++seq, type: "event" });
          }, 30_000);
        }
        if (mockError || !isRecord(frame.params) || !isRecord(payload)) {
          return;
        }
        const sessionAbort = method === "sessions.abort" && payload.status === "aborted";
        const sessionKey = sessionAbort ? frame.params.key : frame.params.sessionKey;
        if (
          typeof sessionKey === "string" &&
          (sessionAbort || (method === "chat.abort" && payload.aborted === true))
        ) {
          const runIds = sessionAbort
            ? payload.abortedRunId
              ? [payload.abortedRunId]
              : []
            : Array.isArray(payload.runIds)
              ? payload.runIds
              : [];
          for (const runId of runIds) {
            emitGatewayEvent(this, "chat", { runId, sessionKey, state: "aborted" });
          }
          const session = sessions.sessionInfo(sessionKey);
          emitGatewayEvent(this, "sessions.changed", {
            ...session,
            sessionKey,
            reason: "lifecycle",
            ts: Date.now(),
            session,
          });
        }
      };
      const dispatch = prepareResponse(method, frame.params, this, respond);
      if (dispatch) {
        methodDelays.schedule(method, () => {
          if (this.readyState === MockWebSocket.OPEN) {
            dispatch();
          }
        });
      }
    }

    suspend(): void {
      if (this.tickTimer !== null) {
        window.clearInterval(this.tickTimer);
        this.tickTimer = null;
      }
    }

    deliver(frame: unknown): void {
      if (this.readyState !== MockWebSocket.OPEN) {
        return;
      }
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      presence.afterHello(frame, (payload) => emitGatewayEvent(this, "presence", payload));
    }
  }

  const exposed: ControlUiMockGateway = {
    get sessionListResponseFacts() {
      return responseFixtures.sessionListResponseFacts;
    },
    get online() {
      return online;
    },
    closeLatest(code, reason) {
      MockWebSocket.latest?.close(code ?? 1006, reason ?? "mock close");
    },
    deliverLatest(frame) {
      MockWebSocket.latest?.deliver(frame);
    },
    deferNext(method, match, options) {
      deferredRequests.defer({ method, match, exactParams: options?.exactParams });
      return exposed.findRequests(method, match, options).length;
    },
    emit(event, payload) {
      emitGatewayEvent(MockWebSocket.latest, event, payload);
    },
    findRequests: (method, match, options) =>
      requests.filter(
        (request) =>
          (!method || request.method === method) &&
          deferredRequests.matches(request.params, { match, exactParams: options?.exactParams }),
      ),
    rejectDeferred(method, error, options) {
      for (const response of deferredRequests.take(method, options)) {
        response.respond({
          __mockError: {
            code: error?.code ?? defaultRejection.code,
            message: error?.message ?? defaultRejection.message,
            ...(error?.details ? { details: error.details } : {}),
            ...(error?.retryable ? { retryable: true } : {}),
          },
        });
      }
    },
    requests,
    resolveDeferred(method, payload, options) {
      for (const response of deferredRequests.take(method, options)) {
        if (response.method === "config.get" && !response.isOpen()) {
          continue;
        }
        const responsePayload = payload ?? buildResponse(response.method, response.params);
        response.respond(
          responseFixtures.applyAgentModel(response.method, responsePayload),
          payload == null && !requestHandlers.has(method),
        );
      }
    },
    suspendLatest() {
      MockWebSocket.latest?.suspend();
    },
    setOnline(nextOnline) {
      online = nextOnline;
      try {
        if (online) {
          window.sessionStorage.removeItem(offlineStateKey);
        } else {
          window.sessionStorage.setItem(offlineStateKey, "1");
        }
      } catch {}
      const transitionSockets = sockets.flatMap(({ socket }) => (socket ? [socket] : []));
      if (!online) {
        for (const socket of transitionSockets) {
          socket.close(1006, "mock offline");
        }
        return;
      }
      for (const socket of transitionSockets) {
        socket.openConnection();
      }
    },
    setGatewayBootId(nextBootId) {
      gatewayBootId = nextBootId;
    },
    setServerBuildId(nextBuildId) {
      serverBuildId = nextBuildId;
      try {
        window.sessionStorage.setItem(serverBuildIdStateKey, nextBuildId);
      } catch {}
    },
    setOperatorScopes(scopes) {
      scenario.operatorScopes = [...scopes];
    },
    getSessionRow: sessions.requireSessionInfo,
    setSessionRow: sessions.replaceCanonicalRow,
    setRequestHandler(method, handler) {
      requestHandlers.set(method, handler);
    },
    setMethodDelay: methodDelays.set,
    setMethodResponse(method, payload) {
      if (
        method === "config.get" &&
        configReadbackIndexes.size > 0 &&
        !preferenceFixtures.sameValue(scenario.methodResponses[method], payload)
      ) {
        configReadbackIndexes.clear();
      }
      scenario.methodResponses[method] = payload;
      responseFixtures.resetSequence(method);
      methodResponseOverrides[method] = payload;
      if (method === "config.get") {
        if (isConfigScript(payload) || fixtureRejected(payload)) {
          persistMockConfig();
        } else {
          selectConfigFixture(payload);
        }
      }
      try {
        window.sessionStorage.setItem(
          methodResponseOverridesStorageKey,
          JSON.stringify(methodResponseOverrides),
        );
      } catch {}
    },
    setSessionsListResponse(payload) {
      sessions.replaceCanonicalList(payload.sessions);
      persistCanonicalSessions(payload.sessions);
      this.setMethodResponse("sessions.list", responseFixtures.sessionList(payload));
    },
    setSessionVisibility(key, expectedSessionId, visibility) {
      const result = sessions.setVisibility(key, expectedSessionId, visibility);
      if (!("__mockError" in result)) {
        const rows = sessions.list();
        persistCanonicalSessions(rows);
        this.setMethodResponse("sessions.list", responseFixtures.sessionList({ sessions: rows }));
      }
      return result;
    },
    setSessionSharingPolicy(policy) {
      scenario.allowedSessionVisibilities = policy.allowedSessionVisibilities;
      scenario.hasMultipleSessionSharingIdentities = policy.hasMultipleSessionSharingIdentities;
    },
    setHistoryMessages(messages) {
      historyMessagesOverridden = true;
      scenario.historyMessages = Array.isArray(messages) ? messages : [];
      for (const method of ["chat.startup", "chat.history"]) {
        const configuredHistory = scenario.methodResponses[method];
        if (isRecord(configuredHistory) && !responseFixtures.cases(configuredHistory)) {
          configuredHistory.messages = scenario.historyMessages;
        }
      }
    },
    socketCount() {
      return sockets.length;
    },
    socketStates() {
      return sockets.map(({ socket, url }) => ({
        readyState: socket?.readyState ?? MockWebSocket.CLOSED,
        state:
          socket?.readyState === MockWebSocket.CONNECTING
            ? "connecting"
            : socket?.readyState === MockWebSocket.OPEN
              ? "open"
              : socket?.readyState === MockWebSocket.CLOSING
                ? "closing"
                : "closed",
        url,
      }));
    },
    socketUrls() {
      return sockets.map((socket) => socket.url);
    },
  };

  (window as MockGatewayWindow).openclawControlUiE2eGateway = exposed;
  const RoutedWebSocket = function (url: string | URL, protocols?: string | string[]) {
    const resolvedUrl = String(url);
    const isViteHmr = Array.isArray(protocols)
      ? protocols.includes("vite-hmr")
      : protocols === "vite-hmr";
    if (
      isViteHmr ||
      scenario.webSocketPassthroughPrefixes.some((prefix) => resolvedUrl.startsWith(prefix))
    ) {
      return new NativeWebSocket(resolvedUrl, protocols);
    }
    return new MockWebSocket(resolvedUrl);
  };
  RoutedWebSocket.prototype = MockWebSocket.prototype;
  Object.assign(RoutedWebSocket, {
    CLOSED: MockWebSocket.CLOSED,
    CLOSING: MockWebSocket.CLOSING,
    CONNECTING: MockWebSocket.CONNECTING,
    OPEN: MockWebSocket.OPEN,
  });
  window.WebSocket = RoutedWebSocket as unknown as typeof WebSocket;
  window.addEventListener("pagehide", () => {
    MockWebSocket.latest?.sessionMessageSubscriptions.clear();
    stopRepeatingSessionEvents();
  });
}

export async function installMockGateway(
  page: Page,
  scenario: ControlUiMockGatewayScenario = {},
  options: ControlUiMockGatewayInstallOptions = {},
): Promise<MockGatewayControls> {
  const normalizedScenario = normalizeScenario(scenario);
  const diagnosticEvents = installControlUiE2ePageDiagnosticRing(page);
  await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, (route) =>
    route.fulfill({
      body: JSON.stringify(buildControlUiMockBootstrapConfig(normalizedScenario)),
      contentType: "application/json",
      status: 200,
    }),
  );
  await installControlUiE2eUnhandledRejectionRing(page);
  await installMockGatewayScript(
    page,
    serializeControlUiMockGatewayInitScript(normalizedScenario),
    options,
  );
  if (shouldWaitForControlUiMockRoster(normalizedScenario, scenario.awaitInitialRoster)) {
    installControlUiRosterNavigationWait(page);
  }
  return createMockGatewayControls(
    page,
    normalizedScenario.sessionKey,
    diagnosticEvents,
    normalizedScenario.methodResponses,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, outDir, ...flags] = process.argv.slice(2);
  const protocolFlag = flags.find((flag) => flag.startsWith("--protocol-version="));
  if (
    (command !== "--production-build" &&
      command !== "--production-preview-build" &&
      command !== "--bundled-build") ||
    !outDir ||
    flags.some(
      (flag) =>
        flag !== "--individual-boot-modules" && !/^--protocol-version=[1-9]\d*$/u.test(flag),
    )
  ) {
    throw new Error(
      "Usage: control-ui-e2e.ts <--production-build|--production-preview-build|--bundled-build> <out-dir> [--individual-boot-modules] [--protocol-version=N]",
    );
  }
  await runProductionControlUiBuild(
    outDir,
    {
      includeBootGroups: !flags.includes("--individual-boot-modules"),
      protocolVersion: protocolFlag ? Number(protocolFlag.split("=")[1]) : undefined,
    },
    command === "--bundled-build"
      ? "bundled"
      : command === "--production-preview-build"
        ? "production-preview"
        : "production",
  );
}
