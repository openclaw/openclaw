// @vitest-environment node
import { createHash } from "node:crypto";
import fs, { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { build, createServer, type Alias } from "vite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  hashControlUiTranslationText,
  loadControlUiTranslationMemory,
} from "../../../scripts/lib/control-ui-i18n-catalog-values.ts";
import {
  loadControlUiSourceCatalog,
  readControlUiSourceCatalog,
} from "../../../scripts/lib/control-ui-i18n-catalog.ts";
import { flattenTranslations } from "../../../scripts/lib/control-ui-i18n-sync-plan.ts";
import { selectControlUiRoutePreloads } from "../../../src/gateway/control-ui-route-preloads.ts";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import { controlUiCodeSplitting } from "../../config/control-ui-chunking.ts";
import { controlUiLocaleModulesPlugin } from "../../config/control-ui-locales.ts";
import { extractControlUiStartupAssetPaths } from "../../config/control-ui-startup-assets.ts";
import controlUiViteConfig, {
  createControlUiPrecompressedAssetVariants,
  resolveControlUiBuildInfo,
  resolveSourcePackageAliasesForVite,
  resolveTsconfigPathAliasesForVite,
} from "../../vite.config.ts";
import { configHintTranslationKey } from "../i18n/lib/config-hint-translation.ts";
import type { TranslationMap } from "../i18n/lib/types.ts";
import { en } from "../i18n/locales/en.ts";

const childProcessMocks = vi.hoisted(() => {
  vi.resetModules();
  return { execFileSync: vi.fn() };
});
const fsMocks = vi.hoisted(() => ({ existsSync: vi.fn(), readFileSync: vi.fn() }));
const viteMocks = vi.hoisted(() => ({ runnerImport: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  childProcessMocks.execFileSync.mockImplementation(actual.execFileSync);
  return { ...actual, execFileSync: childProcessMocks.execFileSync };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  fsMocks.existsSync.mockImplementation(actual.existsSync);
  fsMocks.readFileSync.mockImplementation(actual.readFileSync);
  return { ...actual, existsSync: fsMocks.existsSync, readFileSync: fsMocks.readFileSync };
});

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  viteMocks.runnerImport.mockImplementation(actual.runnerImport);
  return { ...actual, runnerImport: viteMocks.runnerImport };
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const baseLocaleId = "\0virtual:openclaw-control-ui-locale/fr";
const commit = "0123456789abcdef0123456789abcdef01234567";
const buildInfo = {
  version: "2026.7.10",
  commit,
  commitAt: "2026-07-10T11:22:33.000Z",
  builtAt: "2026-07-10T12:34:56.000Z",
  branch: null,
  dirty: null,
  release: false,
  buildId: "mock-artifact",
};

it("refreshes the development first-paint asset and integrity after token edits", async () => {
  const read = fs.readFileSync;
  const base = path.join(repoRoot, "ui/src/styles/base.css");
  let tokens = readFileSync(base, "utf8");
  const readMock = vi.spyOn(fs, "readFileSync");
  onTestFinished(() => readMock.mockRestore());
  await readMock.withImplementation(
    (...args: Parameters<typeof readFileSync>) => (args[0] === base ? tokens : read(...args)),
    async () => {
      const owner = controlUiViteConfig({ command: "serve", buildInfo }).plugins?.find(
        (plugin) =>
          plugin &&
          typeof plugin === "object" &&
          "name" in plugin &&
          plugin.name === "control-ui-theme-presentation",
      );
      expect(owner).toBeDefined();
      const server = await createServer({
        configFile: false,
        publicDir: false,
        logLevel: "silent",
        plugins: [owner],
        optimizeDeps: { noDiscovery: true },
        server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      });
      try {
        await server.listen();
        const origin = server.resolvedUrls!.local[0]!;
        const reload = async () => {
          const html = await server.transformIndexHtml(
            "/",
            "<html><head><script>var bootPresentationAsset; /* control-ui-theme-presentation */</script></head></html>",
          );
          const asset = html.match(/assets\/theme-presentation-[a-f0-9]+\.js/u)?.[0];
          expect(asset).toBeDefined();
          const response = await fetch(new URL(asset!, origin));
          expect(response.status).toBe(200);
          const source = await response.text();
          expect(html).toContain("sha256-" + createHash("sha256").update(source).digest("base64"));
          return { asset, source };
        };
        const first = await reload();
        tokens += "\n:root { --example-color: #123456; }";
        const next = await reload();
        expect(next.asset).not.toBe(first.asset);
        expect(next.source).toContain("--example-color:");
        const previous = await fetch(new URL(first.asset!, origin));
        expect(previous.status).toBe(200);
        expect(await previous.text()).toBe(first.source);
      } finally {
        await server.close();
      }
    },
  );
});

it("preloads CSS-gated route entries without promoting optional chunks", async () => {
  const config = controlUiViteConfig({ buildInfo });
  const preload = config.build?.modulePreload;
  if (!preload || typeof preload !== "object" || !preload.resolveDependencies) {
    throw new Error("Expected the Control UI module preload resolver");
  }
  const owner = config.plugins?.find(
    (plugin) =>
      plugin &&
      typeof plugin === "object" &&
      "name" in plugin &&
      plugin.name === "control-ui-static-import-preloads",
  );
  if (!owner) {
    throw new Error("Expected the Control UI preload metadata owner");
  }
  const styledEntry = path.join(repoRoot, "ui/src/pages/config/config-page.tsx");
  const sessionsEntry = path.join(repoRoot, "ui/src/pages/sessions/sessions-page.tsx");
  const cronEntry = path.join(repoRoot, "ui/src/pages/cron/cron-page.tsx");
  const plainEntry = path.join(repoRoot, "ui/src/pages/usage/usage-page.tsx");
  const sources = new Map([
    [
      "/preload-entry.js",
      `globalThis.loadStyled = () => import(${JSON.stringify(styledEntry)}); globalThis.loadSessions = () => import(${JSON.stringify(sessionsEntry)}); globalThis.loadCron = () => import(${JSON.stringify(cronEntry)}); globalThis.loadPlain = () => import(${JSON.stringify(plainEntry)}); globalThis.loadOptional = () => import("/optional.js");`,
    ],
    [styledEntry, 'import "/nested.js"; export const ready = true;'],
    [sessionsEntry, 'import "/nested.js"; export const sessionsReady = true;'],
    [cronEntry, 'import "/nested.js"; export const cronReady = true;'],
    ["/nested.js", 'import "/style.css"; globalThis.styled = true;'],
    [plainEntry, "export const ready = true;"],
    ["/optional.js", 'import "/style.css"; export const ready = true;'],
    ["/style.css", ".fixture { color: red; }"],
  ]);
  const requests = new Map<string, string[]>();
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: "silent",
    plugins: [
      {
        name: "preload-fixture",
        enforce: "pre",
        resolveId: (id) => (sources.has(id) ? id : null),
        load: (id) => sources.get(id),
      },
      owner,
    ],
    build: {
      write: false,
      minify: false,
      rolldownOptions: { input: "/preload-entry.js" },
      modulePreload: {
        ...preload,
        resolveDependencies: (filename, deps, context) => {
          const resolved = preload.resolveDependencies!(filename, deps, context);
          requests.set(filename, resolved);
          return resolved;
        },
      },
    },
  });
  if (Array.isArray(result) || !("output" in result)) {
    throw new Error("Expected one fixture build");
  }
  const chunks = result.output.filter((asset) => asset.type === "chunk");
  const styled = chunks.find((chunk) => chunk.facadeModuleId === styledEntry)!;
  const sessions = chunks.find((chunk) => chunk.facadeModuleId === sessionsEntry)!;
  const cron = chunks.find((chunk) => chunk.facadeModuleId === cronEntry)!;
  const plain = chunks.find((chunk) => chunk.facadeModuleId === plainEntry)!;
  const optional = chunks.find((chunk) => chunk.facadeModuleId === "/optional.js")!;
  expect(requests.get(styled.fileName)).toContain(styled.fileName);
  expect(requests.get(sessions.fileName)).toContain(sessions.fileName);
  expect(requests.get(cron.fileName)).toContain(cron.fileName);
  expect(requests.get(plain.fileName)).not.toContain(plain.fileName);
  expect(requests.get(optional.fileName)).not.toContain(optional.fileName);
  expect(
    preload.resolveDependencies("assets/page.js", ["assets/shared.js"], {
      hostType: "html",
      hostId: "index.html",
    }),
  ).toEqual(["assets/shared.js"]);
});

type Catalog = TranslationMap & { common: TranslationMap };
const labeledCatalog = (label: string): Catalog => ({
  common: { health: label },
  configHints: { fixture: { label } },
});
const resolveBuildInfo = (sources: Parameters<typeof resolveControlUiBuildInfo>[0] = {}) =>
  resolveControlUiBuildInfo({
    env: {},
    readGitCommit: () => null,
    readGitBranch: () => null,
    readGitDirty: () => null,
    readPackageVersion: () => null,
    ...sources,
  });

function hook<T extends (...args: never[]) => unknown>(value: T | { handler: T } | undefined) {
  return typeof value === "function" ? value : value?.handler;
}

async function localeHooks(aliases: Alias[] = [], building = false) {
  const plugin = controlUiLocaleModulesPlugin();
  const configResolved = hook(plugin.configResolved);
  const alias = [
    ...aliases,
    ...resolveSourcePackageAliasesForVite(),
    ...resolveTsconfigPathAliasesForVite(),
  ];
  await configResolved?.call(
    {} as never,
    { command: building ? "build" : "serve", resolve: { alias } } as never,
  );
  const resolveId = hook(plugin.resolveId);
  const load = hook(plugin.load);
  const watchChange = hook(plugin.watchChange);
  const buildStart = hook(plugin.buildStart);
  if (!resolveId || !load || !watchChange || !buildStart) {
    throw new Error("Expected locale module resolver, loader, and invalidation hooks");
  }
  return { buildStart, resolveId, load, watchChange };
}

it.each([
  { language: "en-US", saved: "ar", dir: "rtl" },
  { language: "fa-IR", saved: null, dir: "rtl" },
  { language: "ar-EG", saved: "en", dir: "ltr" },
  { language: "ar-EG", saved: "invalid", dir: "rtl" },
  { language: "ar-EG", saved: null, dir: "rtl", blocked: true },
])("sets $dir before the document body for $language and saved $saved", async (sample) => {
  const server = await createServer({
    configFile: false,
    logLevel: "silent",
    plugins: [controlUiLocaleModulesPlugin()],
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  let html: string;
  try {
    html = await server.transformIndexHtml(
      "/",
      '<html lang="en"><head><script>window.bootLocale={dir:document.documentElement.dir,lang:document.documentElement.lang,body:document.body};</script></head><body></body></html>',
    );
  } finally {
    await server.close();
  }
  const page = new JSDOM(html, {
    url: "https://gateway.example/",
    runScripts: "dangerously",
    beforeParse(window) {
      Object.defineProperty(window.navigator, "language", { value: sample.language });
      if (sample.blocked) {
        Object.defineProperty(window, "localStorage", {
          get() {
            throw new Error("denied");
          },
        });
      } else if (sample.saved) {
        window.localStorage.setItem("openclaw.i18n.locale", sample.saved);
      }
    },
  });
  try {
    expect(Reflect.get(page.window, "bootLocale")).toEqual({
      dir: sample.dir,
      lang: "en",
      body: null,
    });
  } finally {
    page.window.close();
  }
});

async function loadLocaleSource(
  load: Awaited<ReturnType<typeof localeHooks>>["load"],
  id: string = baseLocaleId,
  addWatchFile: (path: string) => void = vi.fn(),
) {
  const result = await load.call({ addWatchFile } as never, id, {} as never);
  if (typeof result !== "string") {
    throw new Error("Expected locale module loader to return generated source");
  }
  return result;
}

function catalogImport(catalog: Catalog, startup: TranslationMap = { common: catalog.common }) {
  return {
    module: {
      loadControlUiSourceCatalog: () => catalog,
      loadControlUiStartupCatalog: () => startup,
    },
    dependencies: [],
  };
}

const watchedPaths = (addWatchFile: ReturnType<typeof vi.fn>) =>
  addWatchFile.mock.calls.map(([file]) => path.normalize(file));

const withoutMemory = (run: () => Promise<void>) =>
  fsMocks.existsSync.withImplementation(() => false, run);
const withSourceImport = (
  source: Parameters<typeof viteMocks.runnerImport.withImplementation>[0],
  run: () => Promise<void>,
) =>
  withoutMemory(async () => {
    await viteMocks.runnerImport.withImplementation(source, run);
  });
const withMemory = (memory: string, run: () => Promise<void>) =>
  fsMocks.existsSync.withImplementation(
    () => true,
    () => fsMocks.readFileSync.withImplementation(() => memory, run),
  );

function dataModuleUrl(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

async function expectEncodings(
  file: string,
  source: string | Buffer,
  encodings: string[] = [],
  startup?: Set<string>,
) {
  const variants = await createControlUiPrecompressedAssetVariants(file, source, startup);
  expect(variants.map(({ fileName }) => fileName)).toEqual(
    encodings.map((ext) => `${file}.${ext}`),
  );
  return variants;
}

async function executeLocale(
  load: Awaited<ReturnType<typeof localeHooks>>["load"],
  baseSource: string,
  deferNamespaces = false,
) {
  const lazyCatalogPath = path.join(repoRoot, "ui/src/i18n/lib/lazy-catalog.ts");
  const lazyCatalogUrl = pathToFileURL(lazyCatalogPath).href;
  let executableSource = baseSource.replace(
    JSON.stringify(lazyCatalogPath),
    JSON.stringify(lazyCatalogUrl),
  );
  const promisePath = path.join(repoRoot, "src/shared/lazy-promise.ts");
  executableSource = executableSource.replace(
    JSON.stringify(promisePath),
    JSON.stringify(pathToFileURL(promisePath).href),
  );
  for (const match of baseSource.matchAll(/import\("(virtual:[^"]+)"\)/g)) {
    const specifier = match[1]!;
    let source = await loadLocaleSource(load, `\0${specifier}`);
    const shared = /from "(virtual:[^"]+)"/.exec(source)?.[1];
    if (shared) {
      const sharedSource = (await loadLocaleSource(load, `\0${shared}`)).replace(
        JSON.stringify(lazyCatalogPath),
        JSON.stringify(lazyCatalogUrl),
      );
      source = source.replace(JSON.stringify(shared), JSON.stringify(dataModuleUrl(sharedSource)));
    }
    executableSource = executableSource.replace(
      JSON.stringify(specifier),
      JSON.stringify(dataModuleUrl(source)),
    );
  }
  const metadataUrl = pathToFileURL(path.join(repoRoot, "ui/src/i18n/lib/locale-catalog.ts")).href;
  executableSource += `\nexport { getLazyLocaleCatalog } from ${JSON.stringify(metadataUrl)};`;
  const module: {
    default: TranslationMap;
    getLazyLocaleCatalog: typeof import("../i18n/lib/locale-catalog.ts").getLazyLocaleCatalog;
  } = await import(dataModuleUrl(executableSource));
  const catalog = module.default;
  const loadNamespace = async (namespace: string) => {
    await module.getLazyLocaleCatalog(catalog)?.load(namespace);
  };
  const loadAll = async () => {
    await module.getLazyLocaleCatalog(catalog)?.prepare(loadControlUiSourceCatalog());
  };
  if (!deferNamespaces) {
    await loadAll();
  }
  return { catalog, loadNamespace, loadAll };
}

it("emits Brotli and gzip variants only for bundled compressible assets", async () => {
  const source = Array.from(
    { length: 200 },
    (_, index) => `console.log("startup-${index % 97}", ${index % 31});\n`,
  ).join("");
  const boot = new Set(["assets/app-AbCd1234.js"]);
  const variants = await createControlUiPrecompressedAssetVariants(
    "assets/app-AbCd1234.js",
    source,
    boot,
  );
  expect(variants.map((variant) => variant.fileName)).toEqual([
    "assets/app-AbCd1234.js.br",
    "assets/app-AbCd1234.js.gz",
  ]);
  expect(brotliDecompressSync(variants[0]?.source ?? Buffer.alloc(0)).toString()).toBe(source);
  expect(gunzipSync(variants[1]?.source ?? Buffer.alloc(0)).toString()).toBe(source);
  expect(createHash("sha256").update(variants[1]!.source).digest("hex")).toBe(
    "60e4687fc5820ca008c163772ca7f2c11787042a29b21615e43beebd8eb30198",
  );
  expect(variants[1]!.source.subarray(0, 10).toString("hex")).toBe("1f8b08000000000002ff");
  const repeated = await createControlUiPrecompressedAssetVariants(
    "assets/app-AbCd1234.js",
    Buffer.from(source),
    boot,
  );
  expect(repeated).toEqual(variants);
  for (const excluded of ["index.html", "assets/logo.png", "assets/app.js.map"]) {
    await expectEncodings(excluded, source);
  }
});

it("omits sidecars below 128 KiB for deferred scripts but keeps startup compression", async () => {
  const file = "assets/deferred.js";
  const small = "x".repeat(128 * 1024 - 1);
  await expectEncodings(file, small);
  await expectEncodings(file, small, ["br", "gz"], new Set([file]));
  const smallStartup = "x".repeat(24 * 1024);
  await expectEncodings("assets/locale-namespace-es-newSession-AbCd1234.js", smallStartup, [
    "br",
    "gz",
  ]);
  await expectEncodings("sw.js", smallStartup, ["br", "gz"]);
  const belowPluginCutoff = smallStartup.slice(1);
  await expectEncodings("sw.js", belowPluginCutoff, ["br", "gz"]);
  await expectEncodings("assets/plugins/example.js", belowPluginCutoff);
  await expectEncodings("assets/locale-namespace-es-configView-AbCd1234.js", small);
  const boundary = "é".repeat(64 * 1024);
  const variants = await expectEncodings(file, boundary, ["br", "gz"]);
  for (const variant of variants) {
    expect(variant.source.byteLength).toBeLessThan(Buffer.byteLength(boundary));
  }
});

it("precompresses Wasm starting at 18 KiB only when the encoding saves bytes", async () => {
  await expectEncodings("assets/small.wasm", "x".repeat(18 * 1024 - 1));
  const incompressible = Buffer.concat(
    Array.from({ length: 576 }, (_, index) => createHash("sha256").update(String(index)).digest()),
  );
  await expectEncodings("assets/random.wasm", incompressible);
  incompressible.fill(0, incompressible.length - 17);
  await expectEncodings("assets/equal-br.wasm", incompressible);
  incompressible.fill(0, incompressible.length - 59);
  await expectEncodings("assets/equal-gzip.wasm", incompressible, ["br"]);
});

it("keeps small CSS and measured startup assets compressed, excluding deferred route preloads", async () => {
  const html = `
    <script type="module" src="./assets/entry.js"></script>
    <link rel="modulepreload" href="/control/assets/runtime.js">
    <template data-openclaw-route-preloads="chat">
      <link rel="modulepreload" href="./assets/chat.js">
    </template>`;
  const startupAssets = new Set(
    extractControlUiStartupAssetPaths(selectControlUiRoutePreloads(html, null)),
  );
  const source = "export const value = 123;\n".repeat(20);
  for (const fileName of ["assets/entry.js", "assets/runtime.js", "assets/lazy.css"]) {
    await expectEncodings(fileName, source, ["br", "gz"], startupAssets);
  }
  await expectEncodings("assets/chat.js", source, [], startupAssets);
  await expectEncodings("assets/tiny.css", "x", [], startupAssets);
  await expectEncodings("assets/entry.js", "x", [], startupAssets);
});

it("precompresses small chat boot chunks without adding sidecars for optional chunks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "control-ui-boot-compression-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const outDir = path.join(root, "dist");
  const chatEntry = path.join(repoRoot, "ui/src/pages/chat/route-entry.ts");
  const sources = new Map([
    [
      "/entry.js",
      `globalThis.loadChat = () => import(${JSON.stringify(chatEntry)}); globalThis.loadOptional = () => import("/optional.js");`,
    ],
    [chatEntry, `export const label = ${JSON.stringify("chat ".repeat(100))};`],
    ["/optional.js", `export const label = ${JSON.stringify("optional ".repeat(100))};`],
  ]);
  await writeFile(path.join(root, "index.html"), '<script type="module" src="/entry.js"></script>');
  const owner = controlUiViteConfig({ buildInfo }).plugins?.find(
    (plugin) =>
      plugin &&
      typeof plugin === "object" &&
      "name" in plugin &&
      plugin.name === "control-ui-precompressed-assets",
  );
  if (!owner) {
    throw new Error("Expected the Control UI precompression owner");
  }
  const result = await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: "silent",
    plugins: [
      {
        name: "boot-compression-fixture",
        enforce: "pre",
        resolveId: (id) => (sources.has(id) ? id : null),
        load: (id) => sources.get(id),
      },
      owner,
    ],
    build: { outDir, minify: false },
  });
  if (Array.isArray(result) || !("output" in result)) {
    throw new Error("Expected one fixture build");
  }
  const files = readdirSync(path.join(outDir, "assets"));
  const lazy = readFileSync(path.join(outDir, "assets/gzip.list"), "utf8").split("\n");
  for (const [moduleId, compressed] of [
    [chatEntry, true],
    ["/optional.js", false],
  ] as const) {
    const chunk = result.output.find(
      (output) => output.type === "chunk" && output.facadeModuleId === moduleId,
    );
    if (!chunk || chunk.type !== "chunk") {
      throw new Error(`Expected fixture chunk for ${moduleId}`);
    }
    expect(Buffer.byteLength(chunk.code)).toBeLessThan(4096);
    expect(lazy.includes(chunk.fileName)).toBe(compressed);
    for (const suffix of ["br", "gz"]) {
      expect(files.includes(`${path.basename(chunk.fileName)}.${suffix}`)).toBe(compressed);
    }
  }
});

it("uses the supplied artifact identity without reading Git metadata", () => {
  childProcessMocks.execFileSync.mockClear();
  const config = controlUiViteConfig({ command: "serve", buildInfo });
  expect(config.define?.["globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO"]).toBe(
    JSON.stringify(buildInfo),
  );
  expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();
});

it.each(["", "1"])(
  "selects the development watcher with CHOKIDAR_USEPOLLING=%j",
  async (polling) => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", polling);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-ui-watcher-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const config = controlUiViteConfig({ command: "serve", buildInfo: resolveBuildInfo() });
    const server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      server: { ...config.server, middlewareMode: true, hmr: false },
    });
    try {
      expect(server.watcher.options.usePolling).toBe(polling === "1");
      expect(server.watcher.options.useFsEvents).toBe(false);
    } finally {
      await server.close();
    }
  },
);

it("embeds one canonical artifact identity from explicit build inputs", () => {
  expect(
    resolveBuildInfo({
      env: { GIT_COMMIT: commit, OPENCLAW_BUILD_TIMESTAMP: "2026-07-10T12:34:56Z" },
      readGitCommit: () => {
        throw new Error("Explicit identity must not read HEAD");
      },
      readGitCommitTimestamp: (requested) => {
        expect(requested).toBe(commit);
        return buildInfo.commitAt;
      },
      readPackageVersion: () => buildInfo.version,
    }),
  ).toEqual({
    ...buildInfo,
    buildId: "2026.7.10-0123456789ab-2026-07-10T12-34-56.000Z",
  });
});

it("keeps source-build identity stable when no build timestamp is provided", () => {
  const info = resolveBuildInfo({ readGitCommit: () => "a".repeat(40) });
  expect(info).toMatchObject({ builtAt: null, buildId: "aaaaaaaaaaaa" });
});

it("hard-kills every advisory Git read after its deadline", async () => {
  await childProcessMocks.execFileSync.withImplementation(
    ((_file: string, args: readonly string[], options: unknown) => {
      expect(args).toContain("--no-optional-locks");
      expect(options).toMatchObject({ killSignal: "SIGKILL", timeout: 2_000 });
      return args.includes("--format=%ct")
        ? "0\n"
        : args.includes("--abbrev-ref")
          ? "main\n"
          : args.includes("--porcelain")
            ? ""
            : `${"a".repeat(40)}\n`;
    }) as typeof import("node:child_process").execFileSync,
    async () => {
      expect(resolveControlUiBuildInfo({ env: {}, readPackageVersion: () => null })).toMatchObject({
        commit: "a".repeat(40),
        commitAt: "1970-01-01T00:00:00.000Z",
        branch: "main",
        dirty: false,
      });
    },
  );
});

it.each([
  ["checked-out Git", { GITHUB_SHA: "b".repeat(40) }, "c".repeat(40), "c".repeat(40)],
  ["GitHub fallback", { GITHUB_SHA: "b".repeat(40) }, null, "b".repeat(40)],
  [
    "explicit alias",
    { GIT_SHA: "A".repeat(40), GITHUB_SHA: "b".repeat(40) },
    "c".repeat(40),
    "a".repeat(40),
  ],
] as const)("resolves commit identity from %s", (_name, env, git, expectedCommit) => {
  expect(resolveBuildInfo({ env, readGitCommit: () => git })).toMatchObject({
    commit: expectedCommit,
    commitAt: null,
  });
});

it.each([
  ["explicit", { GIT_BRANCH: " feature/from-env ", GITHUB_REF_TYPE: "branch" }, "feature/from-env"],
  ["GitHub branch", { GITHUB_REF_TYPE: "branch" }, "feature/github"],
  ["GitHub tag", { GITHUB_REF_TYPE: "tag" }, "git-fallback"],
  ["checkout", {}, "git-fallback"],
  ["detached HEAD", {}, null],
] as const)("resolves %s branch identity", (name, env, branch) => {
  expect(
    resolveBuildInfo({
      env: { GITHUB_REF_NAME: "feature/github", ...env },
      readGitBranch: () => (name === "detached HEAD" ? "HEAD" : "git-fallback"),
    }).branch,
  ).toBe(branch);
});

it.each([
  ["release", { OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1" }, true, "release-"],
  ["generic selector", { OPENCLAW_VERSION: "latest" }, false, ""],
  ["blank explicit id", { OPENCLAW_CONTROL_UI_BUILD_ID: "   " }, false, ""],
] as const)("builds canonical identity with %s", (_name, env, release, marker) => {
  expect(
    resolveBuildInfo({
      env: { ...env, OPENCLAW_BUILD_TIMESTAMP: "2026-07-10T13:14:15.000Z" },
      readGitCommit: () => "a".repeat(40),
      readGitBranch: () => "release/2026.7.10",
      readGitDirty: () => false,
      readPackageVersion: () => "2026.7.10",
    }),
  ).toMatchObject({
    release,
    buildId: `2026.7.10-${marker}aaaaaaaaaaaa-2026-07-10T13-14-15.000Z`,
  });
});

it.each([
  ["OPENCLAW_CONTROL_UI_RELEASE_BUILD", "true", "must be 1 when set"],
  ["GITHUB_SHA", "bad", "must be a full 40-character hexadecimal SHA"],
  ["GIT_COMMIT", "deadbeef", "must be a full 40-character hexadecimal SHA"],
  [
    "OPENCLAW_BUILD_TIMESTAMP",
    "2026-07-10 12:34:56",
    "must be a valid UTC ISO-8601 timestamp ending in Z",
  ],
] as const)("rejects malformed %s", (key, value, error) => {
  expect(() =>
    resolveBuildInfo({
      env: { [key]: value },
      readGitCommit: () => (key === "GITHUB_SHA" ? null : "a".repeat(40)),
    }),
  ).toThrow(`${key} ${error}`);
});

it("composes the complete source without registering runtime English", () => {
  const before = structuredClone(en);
  const source = loadControlUiSourceCatalog();
  const flat = flattenTranslations(source);
  expect(en).toEqual(before);
  expect(source).not.toBe(en);
  expect(source.configView).not.toBe(en.configView);
  expect(flat.get("activity.runInspector.mode")).toBe("Run inspector");
  expect(flat.get("configView.sections.cron")).toBe("Automations");
});

it("includes every English dependency in the raw source-hash input", async () => {
  const localesDir = path.join(repoRoot, "ui/src/i18n/locales");
  const sourceRaw = await readControlUiSourceCatalog();
  const englishFiles = readdirSync(localesDir).filter(
    (file) => /^en(?:-.+)?\.ts$/.test(file) && !file.endsWith(".test.ts"),
  );
  for (const file of englishFiles) {
    expect(sourceRaw, file).toContain(readFileSync(path.join(localesDir, file), "utf8"));
  }
});

it("keeps namespace URLs in one immutable locale generation across rebuilds", async () => {
  const buildCatalog = async (label: string) => {
    let files: string[] = [];
    await withSourceImport(
      async () =>
        catalogImport({
          common: { health: "Ready" },
          chat: { title: label },
          activity: { title: "Activity" },
        }),
      async () => {
        const result = await build({
          configFile: false,
          logLevel: "silent",
          plugins: [controlUiLocaleModulesPlugin()],
          build: {
            write: false,
            rolldownOptions: {
              input: "virtual:openclaw-control-ui-locale/fr",
              output: { codeSplitting: controlUiCodeSplitting },
            },
          },
        });
        if (Array.isArray(result) || !("output" in result)) {
          throw new Error("Expected one locale fixture build");
        }
        files = result.output
          .map((asset) => asset.fileName)
          .filter((file) => file.startsWith("assets/locale-namespace-fr-"))
          .toSorted();
      },
    );
    return files;
  };
  const first = await buildCatalog("Chat");
  const repeated = await buildCatalog("Chat");
  const changed = await buildCatalog("Conversation");
  expect(first).toHaveLength(2);
  expect(new Set(first.map((file) => file.slice(-11, -3))).size).toBe(1);
  expect(repeated).toEqual(first);
  expect(changed.every((file) => !first.includes(file))).toBe(true);
});

it("packs small and medium optional dictionaries without installing their siblings", async () => {
  const source = {
    common: { health: "Ready" },
    chat: { title: "Chat" },
    activity: { title: "Activity ".repeat(500) },
    usage: { title: "Usage ".repeat(950) },
    skillGroups: { title: "Groups ".repeat(300) },
    skillStatus: { title: "Status ".repeat(300) },
    nativeLinkMenu: { title: "Links ".repeat(400) },
    templatesTrustWarning: { title: "Trust ".repeat(400) },
  };
  await withSourceImport(
    async () => catalogImport(source),
    async () => {
      const { load } = await localeHooks([], true);
      const assets = new Map<string, { fileName: string; source: string }>();
      const result = await load.call(
        {
          addWatchFile: vi.fn(),
          emitFile(asset: { fileName: string; source: string }) {
            const ref = `asset${assets.size}`;
            assets.set(ref, asset);
            return ref;
          },
        } as never,
        baseLocaleId,
        {} as never,
      );
      if (typeof result !== "string") {
        throw new Error("Expected generated locale source");
      }
      expect(assets.size).toBe(7);
      const files = [...assets.values()];
      for (const name of ["chat", "activity", "usage"]) {
        expect(
          files.find((file) => file.fileName.startsWith(`assets/locale-keys-${name}-`))?.source,
        ).toBe(`export default ${JSON.stringify({ [name]: { title: 0 } })};`);
      }
      expect(
        files.find((file) => file.fileName.startsWith("assets/locale-namespace-fr-chat-"))?.source,
      ).toBe('export default ["Chat"];');
      const medium = files.find((file) => file.source.includes("export const activity ="));
      expect(medium?.source).toContain(
        `export const activity = ${JSON.stringify([source.activity.title])};`,
      );
      expect(medium?.source).toContain(
        `export const usage = ${JSON.stringify([source.usage.title])};`,
      );
      let executable = result;
      for (const [ref, asset] of assets) {
        if (asset.fileName.includes("-group-")) {
          expect(Buffer.byteLength(asset.source)).toBeLessThanOrEqual(
            (asset === medium ? 32 : 8) * 1024,
          );
        }
        executable = executable.replaceAll(
          `import.meta.ROLLUP_FILE_URL_${ref}`,
          JSON.stringify(dataModuleUrl(asset.source)),
        );
      }
      const { catalog, loadNamespace, loadAll } = await executeLocale(load, executable, true);
      expect(catalog).toEqual({ common: source.common });
      await loadNamespace("skillGroups");
      expect(catalog.skillGroups).toEqual(source.skillGroups);
      expect(catalog.skillStatus).toBeUndefined();
      expect(catalog.chat).toBeUndefined();
      expect(catalog.activity).toBeUndefined();
      await loadNamespace("activity");
      expect(catalog.activity).toEqual(source.activity);
      expect(catalog.usage).toBeUndefined();
      await loadAll();
      expect(catalog).toEqual(source);
    },
  );
});

it("shares chat keys with locales that translate different pages", async () => {
  const source = {
    common: { health: "Ready" },
    chat: { title: "Chat" },
    mcpApp: { title: "App" },
  };
  const memory = (rows: Record<string, [string, string]>) =>
    Object.entries(rows)
      .map(([segment_id, [text, translated]]) =>
        JSON.stringify({
          cache_key: segment_id,
          segment_id,
          text,
          text_hash: hashControlUiTranslationText(text),
          translated,
        }),
      )
      .join("\n");
  const memories: Record<string, string> = {
    fr: memory({ "chat.title": ["Chat", "Discussion"] }),
    de: memory({ "mcpApp.title": ["App", "Anwendung"] }),
  };
  await withSourceImport(
    async () => catalogImport(source),
    async () => {
      await withMemory("", async () => {
        await fsMocks.readFileSync.withImplementation(
          (file) => memories[path.basename(String(file)).slice(0, 2)] ?? "",
          async () => {
            const { load } = await localeHooks([], true);
            const assets = new Map<string, { source: string }>();
            const emitFile = (asset: { source: string }) => {
              const ref = `asset${assets.size}`;
              assets.set(ref, asset);
              return ref;
            };
            const catalogs: TranslationMap[] = [];
            for (const locale of ["fr", "de"]) {
              const generated = await load.call(
                { addWatchFile: vi.fn(), emitFile } as never,
                `\0virtual:openclaw-control-ui-locale/${locale}`,
                {} as never,
              );
              if (typeof generated !== "string") {
                throw new Error("Expected locale module loader to return generated source");
              }
              let executable = generated;
              for (const [ref, asset] of assets) {
                executable = executable.replaceAll(
                  `import.meta.ROLLUP_FILE_URL_${ref})`,
                  `${JSON.stringify(dataModuleUrl(asset.source))})`,
                );
              }
              const { catalog, loadAll } = await executeLocale(load, executable, true);
              await loadAll();
              catalogs.push(catalog);
            }
            expect(catalogs).toEqual([
              { chat: { title: "Discussion" } },
              { mcpApp: { title: "Anwendung" } },
            ]);
          },
        );
      });
    },
  );
});

it("defers page and config-hint translations until their namespace loads", async () => {
  const { load, resolveId } = await localeHooks();
  const resolve = (id: string) => resolveId.call({} as never, id, undefined, {} as never);
  const baseId = "virtual:openclaw-control-ui-locale/fr";
  const configHintsId = "virtual:openclaw-control-ui-locale-config-hints/fr";
  const resolvedBase = await resolve(baseId);
  expect(resolvedBase).toBe(`\0${baseId}`);
  expect(await resolve(configHintsId)).toBe(`\0${configHintsId}`);
  const activityId = "virtual:openclaw-control-ui-locale-namespace/fr/activity";
  expect(await resolve(activityId)).toBe(`\0${activityId}`);
  expect(await resolve(`${baseId}/../../secret`)).toBeNull();
  const addWatchFile = vi.fn();
  const baseSource = await loadLocaleSource(load, resolvedBase as string, addWatchFile);
  const { catalog, loadNamespace } = await executeLocale(load, baseSource, true);
  expect(flattenTranslations(catalog).has("activity.runInspector.mode")).toBe(false);
  expect(catalog.configHints).toBeUndefined();
  const memoryPath = path.join(repoRoot, "ui/src/i18n/.i18n/fr.tm.jsonl");
  const loadingText = flattenTranslations(en).get("common.loading");
  if (typeof loadingText !== "string") {
    throw new Error("Expected English loading source");
  }
  const loadingEntry = [...loadControlUiTranslationMemory(memoryPath).values()].find(
    (entry) =>
      (entry.segment_id === "common.loading" || entry.segment_ids?.includes("common.loading")) &&
      (entry.text_hash ?? hashControlUiTranslationText(entry.text)) ===
        hashControlUiTranslationText(loadingText),
  );
  expect(loadingEntry).toBeDefined();
  expect(flattenTranslations(catalog).get("common.loading")).toBe(loadingEntry?.translated);
  await loadNamespace("activity");
  expect(flattenTranslations(catalog).get("activity.runInspector.mode")).toBeTypeOf("string");
  expect(catalog.configHints).toBeUndefined();
  expect(flattenTranslations(catalog).has("runtimeErrors.nativeTimeout")).toBe(false);
  expect(catalog.notificationErrors).toBeUndefined();
  expect(catalog.nativeDeviceEditError).toBeUndefined();
  await loadNamespace("notificationErrors");
  expect(flattenTranslations(catalog).get("notificationErrors.testFailed")).toBeTypeOf("string");
  expect(flattenTranslations(catalog).has("runtimeErrors.nativeTimeout")).toBe(false);
  expect(catalog.nativeDeviceEditError).toBeUndefined();
  await loadNamespace("configHints");
  expect(catalog.configHints).toBeTypeOf("object");
  expect(addWatchFile).toHaveBeenCalledWith(memoryPath);
  const watchedFiles = watchedPaths(addWatchFile);
  for (const source of [
    "scripts/lib/control-ui-i18n-catalog.ts",
    "ui/src/i18n/locales/en-activity.ts",
    "src/config/schema.hints.ts",
    "src/config/schema.help.ts",
    "src/config/schema.labels.ts",
    "packages/net-policy/src/redact-sensitive-url.ts",
  ]) {
    expect(watchedFiles).toContain(path.join(repoRoot, source));
  }
});

it("bootstraps only an absent locale memory from the English catalog", async () => {
  const { load } = await localeHooks();
  const baseId = baseLocaleId;
  const addWatchFile = vi.fn();
  await withoutMemory(async () => {
    const baseSource = await loadLocaleSource(load, baseId, addWatchFile);
    const { catalog, loadAll } = await executeLocale(load, baseSource, true);
    expect(flattenTranslations(catalog).has("activity.runInspector.mode")).toBe(false);
    expect(catalog.configHints).toBeUndefined();
    await loadAll();
    expect(flattenTranslations(catalog)).toEqual(flattenTranslations(loadControlUiSourceCatalog()));
    expect(watchedPaths(addWatchFile)).toContain(path.join(repoRoot, "src/config/schema.hints.ts"));
  });
});

it.each([
  ["empty", "", "Control UI fr translation memory is missing or empty"],
  ["malformed", "{", SyntaxError],
] as const)("rejects %s locale memory", async (_name, memory, expected) => {
  const { load } = await localeHooks();
  await fsMocks.readFileSync.withImplementation(
    () => memory,
    async () => {
      await expect(loadLocaleSource(load, baseLocaleId, vi.fn())).rejects.toThrow(expected);
    },
  );
});

it.each([
  ["stale resolved", "resolve", true],
  ["stale rejected", "reject", true],
  ["current rejected", "reject", false],
] as const)("recovers a %s source-catalog generation", async (_name, outcome, invalidate) => {
  const staleImport = deferred<ReturnType<typeof catalogImport>>();
  const currentCatalog = labeledCatalog("current");
  let imports = 0;
  const sourceImport = vi.fn(async () =>
    imports++ === 0 ? staleImport.promise : catalogImport(currentCatalog),
  );
  await withSourceImport(sourceImport, async () => {
    const { load, watchChange } = await localeHooks();
    let baseSourcePromise = loadLocaleSource(load);
    await vi.waitFor(() => expect(sourceImport).toHaveBeenCalledOnce());
    if (invalidate) {
      await watchChange.call({} as never, "src/config/schema.hints.ts", {} as never);
    }
    if (outcome === "resolve") {
      staleImport.resolve(catalogImport(labeledCatalog("stale")));
    } else {
      const error = new Error("source import failed");
      staleImport.reject(error);
      if (!invalidate) {
        await expect(baseSourcePromise).rejects.toBe(error);
        baseSourcePromise = loadLocaleSource(load);
      }
    }
    const baseSource = await baseSourcePromise;
    const { catalog } = await executeLocale(load, baseSource);
    expect(catalog).toEqual(currentCatalog);
    expect(sourceImport).toHaveBeenCalledTimes(2);
  });
});

it("reloads configured source aliases instead of installed package outputs", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "control-ui-locale-")));
  const entry = path.join(root, "catalog.ts");
  const dependency = path.join(root, "labels.ts");
  const installedPackage = path.join(root, "node_modules/@fixture/labels");
  const { runnerImport } = await vi.importActual<typeof import("vite")>("vite");
  try {
    await writeFile(
      entry,
      'import { label } from "@fixture/labels";\n' +
        "export const loadControlUiSourceCatalog = () => " +
        "({ common: { health: label }, configHints: { fixture: { label } } });\n" +
        "export const loadControlUiStartupCatalog = () => ({ common: { health: label } });\n",
    );
    await mkdir(installedPackage, { recursive: true });
    await writeFile(
      path.join(installedPackage, "package.json"),
      JSON.stringify({ name: "@fixture/labels", type: "module", exports: "./index.js" }),
    );
    await writeFile(path.join(installedPackage, "index.js"), 'export const label = "stale";\n');
    await writeFile(dependency, 'export const label = "first";\n');
    await withSourceImport(
      (_entry, config) => runnerImport(entry, config),
      async () => {
        const { load, watchChange } = await localeHooks([
          { find: "@fixture/labels", replacement: dependency },
        ]);
        const addWatchFile = vi.fn();
        const readCatalog = async () => {
          const base = await loadLocaleSource(load, baseLocaleId, addWatchFile);
          return (await executeLocale(load, base)).catalog;
        };
        expect(await readCatalog()).toEqual(labeledCatalog("first"));
        expect(watchedPaths(addWatchFile)).toContain(dependency);
        await writeFile(dependency, 'export const label = "second";\n');
        await watchChange.call({} as never, dependency, {} as never);
        expect(await readCatalog()).toEqual(labeledCatalog("second"));
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("invalidates a resolved locale generation at build start", async () => {
  const catalogs = ["first", "second"].map((label) => ({
    common: { health: label },
    configHints: { [label]: { label } },
  }));
  let imports = 0;
  await withSourceImport(
    async () => catalogImport(catalogs[imports++]!, { common: { health: "health" } }),
    async () => {
      const { buildStart, load } = await localeHooks();
      const firstBase = await loadLocaleSource(load);
      const first = await executeLocale(load, firstBase);
      expect(first.catalog).toEqual(catalogs[0]);
      await buildStart.call({} as never, {} as never);
      const secondBase = await loadLocaleSource(load);
      const second = await executeLocale(load, secondBase);
      expect(second.catalog).toEqual(catalogs[1]);
    },
  );
});

it("omits stale config and Settings translations so runtime English can resolve them", async () => {
  const { load } = await localeHooks();
  const currentHintText = "Gateway Token";
  const currentHintKey = configHintTranslationKey("gateway.auth.token", "label", currentHintText);
  const staleHintText = "Old Gateway Token";
  const staleHintKey = configHintTranslationKey("gateway.auth.token", "label", staleHintText);
  const memory = (
    [
      ["configView.chatPrefs.title", "Chat", "Discussion", false],
      ["updates.page.intro", "Retired update introduction", "Obsolete", false],
      [currentHintKey, currentHintText, "Ağ geçidi belirteci", true],
      [staleHintKey, staleHintText, "Eski ağ geçidi belirteci", true],
    ] as const
  )
    .map(([segment_id, text, translated, hint]) =>
      JSON.stringify({
        cache_key: segment_id,
        segment_id,
        ...(hint ? { text } : {}),
        text_hash: hashControlUiTranslationText(text),
        translated,
      }),
    )
    .join("\n");
  await withMemory(memory, async () => {
    const baseSource = await loadLocaleSource(load);
    const { catalog } = await executeLocale(load, baseSource);
    const flat = flattenTranslations(catalog);
    expect(flat.get("configView.chatPrefs.title")).toBe("Discussion");
    expect(flat.get(currentHintKey)).toBe("Ağ geçidi belirteci");
    expect(flat.has("updates.page.intro")).toBe(false);
    expect(flat.has(staleHintKey)).toBe(false);
  });
});
