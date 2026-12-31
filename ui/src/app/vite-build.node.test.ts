// @vitest-environment node
import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { build, createLogger, type InlineConfig, type Plugin } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectControlUiRoutePreloads } from "../../../src/gateway/control-ui-route-preloads.ts";
import {
  listDirectoryTreeStrict,
  listDirectoryTreeStrictSync,
} from "../../../src/infra/directory-walk.js";
import {
  controlUiBootManifestKey,
  controlUiCodeSplitting,
} from "../../config/control-ui-chunking.ts";
import { controlUiPluginDistributionsPlugin } from "../../config/control-ui-plugin-distributions.ts";
import controlUiViteConfig from "../../vite.config.ts";
import { normalizeControlUiBuildInfo } from "../build-info-normalizers.ts";

function readBuiltIdentity(html: string): { buildId: string } {
  const encoded = /globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(.*?);<\/script>/u.exec(html)?.[1];
  assert.ok(encoded, "built document must carry its artifact identity");
  return JSON.parse(encoded);
}

const uiPath = (file: string) => fileURLToPath(new URL(`../${file}`, import.meta.url));
let root: string;
let outDir: string;
const info = vi.fn<(message: string) => void>();
const writeRoot = (file: string, source: string) => fs.writeFile(path.join(root, file), source);
const writeFiles = (files: Record<string, string>) =>
  Promise.all(Object.entries(files).map(([file, source]) => writeRoot(file, source)));
const readOutput = (file: string) => fs.readFile(path.join(outDir, file), "utf8");
const readAsset = (file: string) => readOutput(`assets/${file}`);
const assetNames = () => fs.readdir(path.join(outDir, "assets"));
const readBytes = (file: string) => fs.readFile(path.join(outDir, "assets", file));
function setOutput(
  config: InlineConfig,
  output: NonNullable<NonNullable<InlineConfig["build"]>["rolldownOptions"]>["output"],
) {
  config.build = { ...config.build, rolldownOptions: { ...config.build?.rolldownOptions, output } };
}
function offlineAssets(worker: string) {
  const boot: { assets: Array<{ path: string }> } = JSON.parse(
    /const OFFLINE_BOOT = (.+);/u.exec(worker)![1]!,
  );
  return boot.assets.map((asset) => asset.path);
}
const missingOutput = (file: string) =>
  expect(fs.stat(path.join(outDir, file))).rejects.toMatchObject({ code: "ENOENT" });
const readAssets = async (names: string[], extension: string) =>
  Promise.all(
    names
      .filter((name) => name.endsWith(extension))
      .map(async (name) => ({
        name,
        source: await readAsset(name),
      })),
  );
function addModules(
  config: InlineConfig,
  modules: Map<string, string>,
  aliases?: Record<string, string>,
) {
  config.plugins = [
    {
      name: "build-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        const resolved = !aliases
          ? id
          : (aliases[id] ??
            (importer && id.startsWith(".") ? path.resolve(path.dirname(importer), id) : null));
        return resolved && modules.has(resolved) ? resolved : null;
      },
      load: (id) => modules.get(id) ?? null,
    },
    ...(config.plugins ?? []),
  ];
}
async function buildOutput(config: InlineConfig) {
  const built = await build(config);
  if (Array.isArray(built) || !("output" in built)) {
    throw new Error("Expected one production bundle");
  }
  return {
    output: built.output,
    names: await assetNames(),
    html: await readOutput("index.html"),
    worker: await readOutput("sw.js"),
  };
}

function createConfig(level: "info" | "silent" = "silent"): InlineConfig {
  info.mockReset();
  const config = controlUiViteConfig({
    outDir,
    buildInfo: normalizeControlUiBuildInfo({
      version: "1.0.0",
      commit: "a".repeat(40),
      dirty: false,
      release: process.env.OPENCLAW_CONTROL_UI_RELEASE_BUILD?.trim() === "1",
    }),
  });
  return {
    ...config,
    plugins: (config.plugins as Plugin[]).map((plugin) =>
      plugin.name === "control-ui-plugin-distributions"
        ? controlUiPluginDistributionsPlugin(root, new Set())
        : plugin,
    ),
    configFile: false,
    root,
    publicDir: false,
    logLevel: level,
    customLogger: createLogger(level, {
      allowClearScreen: false,
      console: { ...console, log: info, error: vi.fn() },
    }),
  };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "control-ui-vite-build-")));
  outDir = path.join(root, "dist");
  await writeFiles({
    "index.html":
      '<script>globalThis.fixtureBooted = true;</script><button>Load</button><script type="module" src="./main.js"></script>',
    "main.js": 'globalThis.load = () => import("./lazy.js");',
    "lazy.js": 'import "./lazy.css"; export const message = "Lazy content loaded";',
    "lazy.css": "body { color: green; }",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it("keeps inline recovery executable and its DOM intact after document compaction", async () => {
  const source = `<head>
    <title>  Keep title spacing  </title>
    <style>/* fallback */ h1 { color: rgb(255, 0, 0); }</style>
    </head><body>
    <h1>Still loading</h1><button>Retry</button>
    <p><span>Keep</span>
      <span>spacing</span></p><pre>  code\n  next</pre><textarea>  draft\n  next</textarea>
    <svg><defs>
      <linearGradient id="gradient">
        <stop offset="0%" stop-color="red" />
      </linearGradient>
    </defs><g>
      <circle r="1" />
      <path d="M 100 -200 L 300 400 L -10 -5 L 30 20 Z" />
      <text>one <tspan> two </tspan> three</text>
    </g></svg>
    <script data-cfasync="false">/* recovery */
      document.querySelector("button").addEventListener("click", function () {
        document.querySelector("h1").textContent = "Retrying";
      });
    </script>
    <script nomodule>window.unsupported = function () { return "Update your browser"; };</script>`;
  await writeRoot("index.html", source + '<script type="module" src="./main.js"></script>');
  const { html: compact } = await buildOutput(createConfig());
  const dom = new JSDOM(compact, { runScripts: "dangerously" });
  const { document } = dom.window;
  expect(document.title).toBe("Keep title spacing");
  expect(document.querySelector("title")?.textContent).toBe("  Keep title spacing  ");
  expect(
    [...document.head.childNodes]
      .filter((node) => node.nodeType === dom.window.Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join(""),
  ).toBe("");
  expect(document.querySelector("h1")?.outerHTML).toBe("<h1>Still loading</h1>");
  expect(document.querySelector("svg path")?.getAttribute("d")).toBe(
    "M100-200L300 400-10-5 30 20Z",
  );
  expect(dom.window.getComputedStyle(document.querySelector("h1")!).color).toBe("rgb(255, 0, 0)");
  document.querySelector("button")!.click();
  expect(document.querySelector("h1")?.textContent).toBe("Retrying");
  expect(document.querySelector("script[nomodule]")?.textContent).not.toMatch(
    /[=]>|\b(?:let|const)\b/u,
  );
  expect(compact).not.toContain("/* recovery */");
  expect(document.querySelector("p")?.textContent).toBe("Keep spacing");
  expect(document.querySelector("pre")?.textContent).toBe("  code\n  next");
  expect(document.querySelector("textarea")?.value).toBe("  draft\n  next");
  expect(document.querySelector("svg")?.textContent).toBe("one  two  three");
  dom.window.close();
});

it("omits already imported JavaScript from lazy preload tables, retaining lazy JS and CSS", async () => {
  const config = createConfig();
  await writeFiles({
    "main.js":
      'import { shared } from "./shared.js"; globalThis.shared = shared; globalThis.load = () => import("./lazy.js"); globalThis.loadPlain = () => import("./plain.js");',
    "shared.js": 'export const shared = "shared";',
    "lazy-only.js": 'export const lazy = "lazy-only";',
    "plain.js":
      'import { lazy } from "./lazy-only.js"; export const message = "No stylesheet wait" + lazy;',
    "lazy.js":
      'import { shared } from "./shared.js"; import { lazy } from "./lazy-only.js"; import "./lazy.css"; export const message = shared + lazy;',
  });
  setOutput(config, {
    codeSplitting: {
      groups: ["shared", "lazy-only"].map((name) => ({
        name,
        test: (id: string) => id === path.join(root, `${name}.js`),
      })),
    },
  });
  const { names, html } = await buildOutput(config);
  const entryName = names.find((name) => /^index-.*\.js$/u.test(name))!;
  const entry = await readAsset(entryName);
  const table = /^const __vite__mapDeps=.*$/mu.exec(entry)?.[0];
  const sharedName = names.find((name) => /^shared-.*\.js$/u.test(name))!;
  const lazyName = names.find((name) => /^lazy-only-.*\.js$/u.test(name))!;
  const plainName = names.find((name) => /^plain-.*\.js$/u.test(name))!;
  expect(entry).toContain(sharedName);
  expect(entry).toContain(plainName);
  expect(table).not.toContain(plainName);
  expect(table).not.toContain(sharedName);
  expect(table).toContain(lazyName);
  expect(table).toMatch(/lazy-[^"/]+\.css/u);
  expect(html).toContain(sharedName);
});

it("fetches deep composer code with the root import without evaluating or route-preloading it", async () => {
  const config = createConfig();
  const content = uiPath("pages/chat/components/chat-composer-plus-menu-content.tsx");
  const subview = uiPath("pages/chat/components/chat-composer-plus-menu-subview.tsx");
  const shared = uiPath("pages/chat/components/chat-composer-plus-menu-frame.tsx");
  addModules(
    config,
    new Map([
      [
        content,
        'globalThis.rootMenuReady = true; export const openDeep = () => import("./chat-composer-plus-menu-subview.tsx");',
      ],
      [
        subview,
        'import { frame } from "./chat-composer-plus-menu-frame.tsx"; globalThis.deepMenuReady = true; export const render = () => frame;',
      ],
      [shared, 'export const frame = "deep frame";'],
    ]),
    { "fixture:menu": content },
  );
  await writeRoot("main.js", 'globalThis.openMenu = () => import("fixture:menu");');
  setOutput(config, {
    codeSplitting: {
      groups: [{ name: "deep-frame", test: (id: string) => id === shared }],
    },
  });
  const { output, html } = await buildOutput(config);
  const chunkWith = (id: string) =>
    output.find((chunk) => chunk.type === "chunk" && id in chunk.modules);
  const rootChunk = chunkWith(content);
  const deepChunk = chunkWith(subview);
  const frameChunk = chunkWith(shared);
  const entry = output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  assert.ok(
    rootChunk?.type === "chunk" &&
      deepChunk?.type === "chunk" &&
      frameChunk?.type === "chunk" &&
      entry?.type === "chunk",
  );
  const table = /^const __vite__mapDeps=.*$/mu.exec(entry.code)?.[0];
  expect(table).toContain(deepChunk.fileName.split("/").at(-1));
  expect(table).toContain(frameChunk.fileName.split("/").at(-1));
  expect(rootChunk.dynamicImports).toContain(deepChunk.fileName);
  expect(rootChunk.imports).not.toContain(deepChunk.fileName);
  expect(entry.imports).not.toContain(deepChunk.fileName);
  expect(html).not.toContain(deepChunk.fileName);
  expect(html).not.toContain(frameChunk.fileName);
});

it("groups catalog cards without eagerly loading the skill reader or Markdown", async () => {
  const config = createConfig();
  const discovery = uiPath("pages/skills/discovery-view.tsx");
  const reader = uiPath("pages/skills/clawhub-skill-page.tsx");
  const grid = uiPath("pages/plugins/catalog-grid.tsx");
  const card = uiPath("pages/plugins/plugin-card.tsx");
  const skeleton = uiPath("pages/plugins/catalog-skeleton.tsx");
  const truncation = uiPath("components/solid/middle-truncated.tsx");
  const controls = uiPath("components/solid/catalog-discovery.tsx");
  const settings = uiPath("components/solid/settings-ui.tsx");
  const workshop = uiPath("pages/skill-workshop/start-page.tsx");
  const markdown = uiPath("../node_modules/markdown-it/dist/markdown-it.mjs");
  addModules(
    config,
    new Map([
      [
        discovery,
        `import { grid } from ${JSON.stringify(grid)}; import { card } from ${JSON.stringify(card)}; import { skeleton } from ${JSON.stringify(skeleton)}; import { controls } from ${JSON.stringify(controls)}; import { truncation } from ${JSON.stringify(truncation)}; export const render = () => grid + card + skeleton + controls + truncation; export const read = () => import(${JSON.stringify(reader)});`,
      ],
      [grid, "export const grid = 'catalog grid';"],
      [card, "export const card = 'catalog card';"],
      [skeleton, "export const skeleton = 'catalog skeleton';"],
      [truncation, "export const truncation = 'middle truncation';"],
      [controls, "export const controls = 'discovery controls';"],
      [settings, "export const settings = 'settings controls';"],
      [
        workshop,
        `import { controls } from ${JSON.stringify(controls)}; import { settings } from ${JSON.stringify(settings)}; export const render = () => controls + settings;`,
      ],
      [
        reader,
        `import { card } from ${JSON.stringify(card)}; import { markdown } from ${JSON.stringify(markdown)}; export const read = () => card + markdown;`,
      ],
      [markdown, "export const markdown = 'reader Markdown';"],
    ]),
  );
  await writeRoot(
    "main.js",
    `globalThis.open = () => import(${JSON.stringify(discovery)}); globalThis.workshop = () => import(${JSON.stringify(workshop)});`,
  );
  setOutput(config, { codeSplitting: controlUiCodeSplitting });
  const { output } = await buildOutput(config);
  const chunks = output.filter((chunk) => chunk.type === "chunk");
  const chunkFor = (id: string) => {
    const chunk = chunks.find((candidate) => id in candidate.modules);
    assert.ok(chunk, `Missing emitted module: ${id}`);
    return chunk;
  };
  const reachable = (fileName: string) => {
    const visited = new Set<string>();
    const pending = [fileName];
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (visited.has(next)) {
        continue;
      }
      visited.add(next);
      const chunk = chunks.find((candidate) => candidate.fileName === next);
      assert.ok(chunk, `Missing emitted chunk: ${next}`);
      pending.push(...chunk.imports);
    }
    return visited;
  };
  const catalogChunk = chunkFor(grid);
  expect(catalogChunk.fileName).toContain("plugin-catalog-runtime");
  for (const id of [card, skeleton, truncation]) {
    expect(chunkFor(id)).toBe(catalogChunk);
  }
  const settingsChunk = chunkFor(settings);
  expect(settingsChunk.fileName).toContain("settings-controls-runtime");
  expect(chunkFor(controls)).toBe(settingsChunk);
  const workshopImports = reachable(chunkFor(workshop).fileName);
  expect(workshopImports.has(settingsChunk.fileName)).toBe(true);
  for (const chunk of [catalogChunk, chunkFor(reader), chunkFor(markdown)]) {
    expect(workshopImports.has(chunk.fileName)).toBe(false);
  }
  const discoveryChunk = chunkFor(discovery);
  const readerChunk = chunkFor(reader);
  expect(discoveryChunk.dynamicImports).toContain(readerChunk.fileName);
  const discoveryImports = reachable(discoveryChunk.fileName);
  const readerImports = reachable(readerChunk.fileName);
  expect(discoveryImports.has(catalogChunk.fileName)).toBe(true);
  for (const chunk of [readerChunk, chunkFor(markdown)]) {
    expect(discoveryImports.has(chunk.fileName)).toBe(false);
    expect(readerImports.has(chunk.fileName)).toBe(true);
  }
  const entry = chunks.find((chunk) => chunk.isEntry);
  assert.ok(entry);
  const startup = reachable(entry.fileName);
  for (const chunk of [catalogChunk, readerChunk, chunkFor(markdown)]) {
    expect(startup.has(chunk.fileName)).toBe(false);
  }
});

it("fetches a locale's co-registered error catalogs in one lazy request", async () => {
  const config = createConfig();
  const prefix = "\0virtual:openclaw-control-ui-locale-namespace/";
  const errors = ["runtimeErrors", "notificationErrors", "nativeDeviceEditError"];
  const ids = errors.map((namespace) => `${prefix}de/${namespace}`);
  const otherLocale = `${prefix}ar/runtimeErrors`;
  const otherNamespace = `${prefix}de/profilePage`;
  const modules = new Map(
    [...ids, otherLocale, otherNamespace].map((id) => [
      id,
      `export default ${JSON.stringify({ [id.split("/").at(-1)!]: id })};`,
    ]),
  );
  addModules(
    config,
    modules,
    Object.fromEntries([...modules.keys()].map((id) => [id.slice(1), id])),
  );
  await writeRoot(
    "main.js",
    [...modules.keys()]
      .map((id, index) => `globalThis.load${index} = () => import(${JSON.stringify(id.slice(1))});`)
      .join("\n"),
  );
  setOutput(config, { codeSplitting: controlUiCodeSplitting });
  const { output, html } = await buildOutput(config);
  const chunks = output.filter((chunk) => chunk.type === "chunk");
  const errorsChunk = chunks.find((chunk) => Object.hasOwn(chunk.modules, ids[0]!))!;
  expect(ids.every((id) => id in errorsChunk.modules)).toBe(true);
  expect(otherLocale in errorsChunk.modules).toBe(false);
  expect(otherNamespace in errorsChunk.modules).toBe(false);
  const entry = chunks.find((chunk) => chunk.isEntry)!;
  expect(entry.dynamicImports.filter((file) => file === errorsChunk.fileName)).toHaveLength(1);
  expect(entry.imports).not.toContain(errorsChunk.fileName);
  expect(html).not.toContain(errorsChunk.fileName);
});

it("preloads only the selected locale's Chat catalogs after the entry graph is admitted", async () => {
  const config = createConfig();
  await writeRoot(
    "main.js",
    `globalThis.locales = [${["zh-CN", "zh-TW", "pt-BR", "de", "ar", "ca"].map((locale) => `() => import(${JSON.stringify(fileURLToPath(new URL(`../i18n/locales/${locale}.ts`, import.meta.url)))})`).join(",")}];`,
  );
  await writeRoot(
    "index.html",
    `<html><head><script>globalThis.beforeBody = { body: document.body, hints: [...document.querySelectorAll('link[rel="modulepreload"]')].map(link => link.getAttribute("href")) };document.addEventListener("readystatechange",()=>{globalThis.afterParse = { state: document.readyState, hints: [...document.querySelectorAll('link[rel="modulepreload"]')].map(link => link.getAttribute("href")) };},{once:true});</script></head><body><script type="module" src="./main.js"></script></body></html>`,
  );
  const { html, output } = await buildOutput(config);
  const emitted = new Set(output.map((asset) => asset.fileName));
  for (const [base, route, saved, language, expected] of [
    ["", "/chat/main/session", "de", "en-US", "de"],
    ["/control", "/chat/main/session", "ar", "en-US", "ar"],
    ["/control", "/chat", null, "de-DE", "de"],
    ["", "/chat", null, "zh-Hans-HK", "zh-CN"],
    ["", "/chat", "invalid", "zh-Hant", "zh-TW"],
    ["", "/chat", null, "pt-PT", "pt-BR"],
    ["", "/chat", null, "ca-ES", "ca"],
    ["", "/chat", "fr", "de-DE", null],
    ["", "/chat", "en", "de-DE", null],
    ["", "/new", "de", "de-DE", null],
    ["", "/settings/appearance", "de", "de-DE", null],
    ["", "/chatty", "de", "de-DE", null],
  ] as const) {
    const page = new JSDOM(
      html.replace("<html>", `<html data-openclaw-control-ui-base-path="${base}">`),
      {
        url: `https://gateway.example${base}${route}`,
        runScripts: "dangerously",
        beforeParse(window) {
          Object.defineProperty(window.navigator, "language", { value: language });
          if (saved) {
            window.localStorage.setItem("openclaw.i18n.locale", saved);
          }
        },
      },
    );
    try {
      const beforeBody = Reflect.get(page.window, "beforeBody");
      expect(beforeBody.body).toBeNull();
      expect(beforeBody.hints.filter((href: string) => !href.includes("/index-"))).toEqual([]);
      await new Promise<void>((resolve) => {
        page.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true });
      });
      const afterParse = Reflect.get(page.window, "afterParse");
      expect(afterParse.state).toBe("interactive");
      const hints = afterParse.hints.filter((href: string) => href.startsWith(`${base}/assets/`));
      expect(hints).toHaveLength(expected ? 15 : 0);
      for (const href of hints) {
        expect(href.startsWith(`${base}/assets/`)).toBe(true);
        const file = href.slice(base.length + 1);
        expect(emitted.has(file)).toBe(true);
        expect(
          file.startsWith(`assets/${expected}-`) ||
            file.startsWith(`assets/locale-namespace-${expected}-`) ||
            file.startsWith(`assets/locale-errors-${expected}-`) ||
            file.startsWith("assets/locale-keys-chat-") ||
            file.startsWith("assets/lazy-catalog-"),
        ).toBe(true);
      }
    } finally {
      page.window.close();
    }
  }
});

it("keeps page styles separate from measured JavaScript boot groups", async () => {
  const config = createConfig();
  const pages = fileURLToPath(new URL("../pages/", import.meta.url));
  const first = path.join(pages, "chunk-fixture-first", "view.ts");
  const second = path.join(pages, "chunk-fixture-second", "view.ts");
  const lazy = path.join(pages, "chunk-fixture-lazy", "view.ts");
  const firstCss = fileURLToPath(new URL("../styles/new-session.css", import.meta.url));
  const secondCss = fileURLToPath(new URL("../styles/chat/composer-progress.css", import.meta.url));
  const lazyCss = path.join(path.dirname(lazy), "view.css");
  const modules = new Map([
    [first, 'import "../../styles/new-session.css"; export const message = "first";'],
    [second, 'import "../../styles/chat/composer-progress.css"; export const message = "second";'],
    [lazy, 'import "./view.css"; export const message = "lazy";'],
    [firstCss, ".first-page { color: red; }"],
    [secondCss, ".second-page { color: blue; }"],
    [lazyCss, ".lazy-page { color: purple; }"],
  ]);
  await writeRoot("initial.css", ".initial-page { color: green; }");
  await writeRoot(
    "main.js",
    'import "./initial.css"; globalThis.loadFirst = () => import("fixture:first"); globalThis.loadSecond = () => import("fixture:second"); globalThis.loadLazy = () => import("fixture:lazy");',
  );
  await writeRoot("index.html", '<head></head><script type="module" src="./main.js"></script>');
  addModules(config, modules, {
    "fixture:first": first,
    "fixture:second": second,
    "fixture:lazy": lazy,
  });
  setOutput(config, {
    strictExecutionOrder: true,
    codeSplitting: {
      ...controlUiCodeSplitting,
      groups: controlUiCodeSplitting.groups.map((group) =>
        group.name === "control-ui-boot-shared"
          ? Object.assign({}, group, {
              test: (id: string) => [first, second, firstCss, secondCss].includes(id),
              minSize: 0,
            })
          : group,
      ),
    },
  });
  const built = await buildOutput(config);
  const lazyChunk = built.output.find((chunk) => chunk.type === "chunk" && lazy in chunk.modules);
  expect(lazyChunk?.type === "chunk" && lazyCss in lazyChunk.modules).toBe(true);
  const { names, html } = built;
  const styles = await readAssets(names, ".css");
  const initial = styles.find(({ source }) => source.includes(".initial-page"))!;
  const firstStyle = styles.find(({ source }) => source.includes(".first-page"))!;
  const secondStyle = styles.find(({ source }) => source.includes(".second-page"))!;
  expect(new Set([initial.name, firstStyle.name, secondStyle.name]).size).toBe(3);
  expect(html).toContain(initial.name);
  expect(html).toMatch(/<link[^>]*rel="preload"[^>]*as="style"[^>]*>/u);
  expect(html).toMatch(/<link[^>]*id="openclaw-boot-styles"[^>]*media="print"[^>]*>/u);
  const page = new JSDOM(html);
  for (const style of [firstStyle, secondStyle]) {
    expect(page.window.document.querySelector(`link[href$="${style.name}"]`)).toBeNull();
  }
  const scripts = (await readAssets(names, ".js")).map(({ source }) => source).join("\n");
  const importMap: { imports: Record<string, string> } = JSON.parse(
    page.window.document.querySelector('script[type="importmap"]')!.textContent!,
  );
  page.window.close();
  for (const style of [firstStyle, secondStyle]) {
    const reference = Object.entries(importMap.imports).find(
      ([, target]) => target === `./assets/${style.name}`,
    )?.[0];
    expect(scripts).toContain(reference ? path.posix.basename(reference) : style.name);
  }
});

it("preloads chat history and live events but leaves streaming Markdown on demand", async () => {
  const entry = uiPath("pages/chat/route-entry.ts");
  const thread = uiPath("pages/chat/components/chat-thread-view.tsx");
  const markdown = uiPath("components/markdown.ts");
  const streaming = uiPath("components/markdown-live.ts");
  const events = uiPath("pages/chat/chat-live-events.runtime.ts");
  const config = createConfig();
  await writeRoot(
    "main.js",
    'globalThis.read = () => import("fixture:chat"); globalThis.listen = () => import("fixture:events");',
  );
  addModules(
    config,
    new Map([
      [entry, 'export { read } from "./components/chat-thread-view.tsx";'],
      [
        thread,
        'import { render } from "../../../components/markdown.ts"; export const read = () => render("history");',
      ],
      [markdown, "export const render = (text) => text.trim();"],
      [
        streaming,
        'import { render } from "./markdown.ts"; export const stream = (text) => render(text) + "…";',
      ],
      [events, 'export const listen = () => import("../../components/markdown-live.ts");'],
    ]),
    { "fixture:chat": entry, "fixture:events": events },
  );
  const { output, html, worker } = await buildOutput(config);
  const chunkFor = (id: string) => {
    const chunk = output.find((item) => item.type === "chunk" && Object.hasOwn(item.modules, id));
    assert.ok(chunk?.type === "chunk", `Expected a chunk for ${id}`);
    return chunk.fileName;
  };
  expect(chunkFor(streaming)).not.toBe(chunkFor(events));
  expect(chunkFor(markdown)).toBe(chunkFor(thread));
  const chat = selectControlUiRoutePreloads(html, "chat");
  expect(chat).toContain(`href="./${chunkFor(thread)}"`);
  expect(chat).toContain(`href="./${chunkFor(events)}"`);
  expect(chat).not.toContain(`href="./${chunkFor(streaming)}"`);
  expect(worker).not.toContain(chunkFor(streaming));
});

it("compresses small route boot modules while leaving deferred modules lazy", async () => {
  const entry = uiPath("pages/chat/route-entry.ts");
  const source = 'export const message = "Route content loaded".repeat(20);';
  const config = createConfig();
  await writeRoot(
    "main.js",
    `globalThis.load = () => import(${JSON.stringify(entry)}); globalThis.loadLazy = () => import("./lazy.js");`,
  );
  addModules(config, new Map([[entry, source]]));
  const built = await buildOutput(config);
  const chunk = built.output.find(
    (item) => item.type === "chunk" && Object.hasOwn(item.modules, entry),
  );
  assert.ok(chunk?.type === "chunk");
  expect(Buffer.byteLength(chunk.code)).toBeLessThan(4096);
  expect(built.html).toContain(chunk.fileName);
  expect(selectControlUiRoutePreloads(built.html, null)).not.toContain(chunk.fileName);
  for (const [extension, decode] of [
    ["gz", gunzipSync],
    ["br", brotliDecompressSync],
  ] as const) {
    expect(decode(await fs.readFile(path.join(outDir, `${chunk.fileName}.${extension}`)))).toEqual(
      Buffer.from(chunk.code),
    );
  }
  const lazy = built.output.find(
    (item) => item.type === "chunk" && item.facadeModuleId === path.join(root, "lazy.js"),
  );
  assert.ok(lazy?.type === "chunk");
  expect(built.html).not.toContain(lazy.fileName);
  await missingOutput(`${lazy.fileName}.gz`);
  await missingOutput(`${lazy.fileName}.br`);
});

it.each(["login", "saved transcript", "draft", "attachment"] as const)(
  "prepares %s assets offline without preloading the wrong modules",
  async (kind) => {
    const attachment = kind === "attachment";
    const entry = uiPath(
      {
        attachment: "components/app-sidebar.tsx",
        login: "components/login-gate-solid.tsx",
        draft: "lib/chat/composer-draft-store.runtime.ts",
        "saved transcript": "lib/protocol-validators.generated/history-state.js",
      }[kind],
    );
    const dependency = attachment
      ? path.join(root, "resize.js")
      : uiPath("components/offline-fixture.ts");
    const modules = new Map<string, string>();
    if (attachment) {
      await fs.writeFile(dependency, 'self.onmessage = () => self.postMessage("resized");');
      modules.set(
        entry,
        `import url from ${JSON.stringify(`${dependency}?worker&url`)}; export const resize = () => new Worker(url);`,
      );
    } else {
      modules.set(
        entry,
        `import { message } from ${JSON.stringify(dependency)}; export const label = message;`,
      );
      modules.set(dependency, 'export const message = "Connect again when online";');
    }
    const config = createConfig();
    await writeRoot("main.js", `globalThis.load = () => import(${JSON.stringify(entry)});`);
    addModules(config, modules);
    const built = await buildOutput(config);
    const chunk = built.output.find(
      (item) => item.type === "chunk" && item.facadeModuleId === entry,
    );
    assert.ok(chunk?.type === "chunk", "Expected the dynamically imported fixture entry");
    const cached = offlineAssets(built.worker);
    if (attachment) {
      const workerFile = built.names.find((name) => /^resize-.*\.js$/u.test(name));
      expect(workerFile).toBeDefined();
      expect(cached).toContain(`assets/${workerFile}`);
      expect(built.html).toContain(chunk.fileName);
      expect(built.html).not.toContain(workerFile);
    } else {
      expect(cached).toEqual(expect.arrayContaining([chunk.fileName, ...chunk.imports]));
      expect(built.html).not.toContain(chunk.fileName);
    }
  },
);

it.each(["unresolved import", "blocked output"])(
  "preserves the original %s diagnostic without finalizing the build",
  async (failure) => {
    const config = createConfig("info");
    if (failure === "unresolved import") {
      await writeRoot("main.js", 'import "./missing-module.js";');
    } else {
      await fs.mkdir(outDir);
      await fs.writeFile(path.join(outDir, "blocked"), "output obstruction");
      config.build = { ...config.build, emptyOutDir: false, assetsDir: "blocked" };
    }
    const result = build(config);
    if (failure === "unresolved import") {
      await expect(result).rejects.toThrow(/Could not resolve.*missing-module\.js/u);
      await expect(result).rejects.not.toThrow(/ENOENT/u);
      await expect(fs.stat(outDir)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect(result).rejects.toThrow(/blocked/u);
      await expect(result).rejects.not.toThrow(/scandir/u);
      expect(await readOutput("blocked")).toBe("output obstruction");
      await missingOutput("sw.js");
    }
    expect(info.mock.calls.flat().join("\n")).not.toMatch(/precompression complete|built in/u);
  },
);

it("keeps the WebKit text-size lock that stops iPhone Safari from boosting small text", async () => {
  await writeRoot("lazy.css", "html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }");

  const { names } = await buildOutput(createConfig());

  const styles = (await readAssets(names, ".css")).map(({ source }) => source).join("\n");
  expect(styles).toContain("-webkit-text-size-adjust:100%");
});

it("finalizes raw browser-fixture assets when precompression is omitted", async () => {
  const config = createConfig();
  await writeRoot(
    "main.js",
    'import catalog from "virtual:openclaw-control-ui-locale/fr"; globalThis.catalog = catalog;',
  );
  config.plugins = config.plugins?.filter(
    (plugin) => !(plugin && "name" in plugin && plugin.name === "control-ui-precompressed-assets"),
  );

  const { names, html, worker } = await buildOutput(config);

  expect(names.some((name) => name.endsWith(".br") || name.endsWith(".gz"))).toBe(false);
  const entry = names.find((name) => /^index-.*\.js$/u.test(name));
  expect(entry).toBeDefined();
  expect(html).toContain(entry);
  const identity = readBuiltIdentity(html);
  expect(worker).toContain(`const EMBEDDED_CACHE_VERSION = "${identity.buildId}";`);
  expect(offlineAssets(worker)).toContain(`assets/${entry}`);
  expect(JSON.parse(await readOutput(".build-inputs.json"))).toEqual(
    expect.arrayContaining([
      "src/config/schema.hints.ts",
      "src/gateway/control-ui-csp.ts",
      "ui/src/app-route-paths.ts",
    ]),
  );
});

it("reports completed compression work before build completion at a bounded cadence", async () => {
  const config = createConfig("info");
  let clockMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockMs);
  const writeFileSync = fsSync.writeFileSync;
  vi.spyOn(fsSync, "writeFileSync").mockImplementation((file, ...args) => {
    writeFileSync(file, ...args);
    if (String(file).endsWith(".br") || String(file).endsWith(".gz")) {
      clockMs += 2_500;
    }
  });
  const activity: Array<{ message: string; elapsed: number; assets: number; sidecars: number }> =
    [];
  info.mockImplementation((message: string) => {
    if (!message.includes("Control UI precompression")) {
      return;
    }
    const emitted = listDirectoryTreeStrictSync(path.join(outDir, "assets")).map(
      (walkEntry) => walkEntry.relativePath,
    );
    activity.push({
      message,
      elapsed: clockMs,
      assets: new Set(
        emitted.filter((name) => /\.(br|gz)$/u.test(name)).map((name) => name.slice(0, -3)),
      ).size,
      sidecars: emitted.filter((name) => /\.(br|gz)$/u.test(name)).length,
    });
    expect(fsSync.existsSync(path.join(outDir, "sw.js"))).toBe(false);
  });
  config.plugins = [
    ...(config.plugins ?? []),
    {
      name: "compression-progress-fixture",
      generateBundle() {
        for (let index = 0; index < 4; index++) {
          this.emitFile({
            type: "asset",
            fileName: `assets/x/${index}.txt`,
            source: "fixture".repeat(3 * 1024),
          });
        }
      },
    },
  ];

  await build(config);

  const emitted = (await listDirectoryTreeStrict(path.join(outDir, "assets"))).map(
    (walkEntry) => walkEntry.relativePath,
  );
  const sidecars = emitted.filter((name) => /\.(br|gz)$/u.test(name));
  const completed = new Set(sidecars.map((name) => name.slice(0, -3))).size;
  expect(completed).toBeGreaterThan(4);
  expect(activity[0]).toMatchObject({ elapsed: 0, assets: 0, sidecars: 0 });
  expect(activity.at(-1)).toMatchObject({
    elapsed: sidecars.length * 2_500,
    assets: completed,
    sidecars: sidecars.length,
  });
  expect(activity.length).toBeGreaterThan(2);
  for (let index = 1; index < activity.length - 1; index++) {
    const elapsed = activity[index]!.elapsed - activity[index - 1]!.elapsed;
    expect(elapsed).toBeGreaterThanOrEqual(10_000);
    expect(elapsed).toBeLessThanOrEqual(12_500);
  }
  expect(activity[0]?.message).toMatch(/starting/u);
  for (const entry of activity.slice(1)) {
    expect(entry.message).toContain(`${entry.assets} assets (${entry.sidecars} sidecars)`);
  }
  expect(activity.at(-1)?.message).toContain("precompression complete");
  await expect(fs.stat(path.join(outDir, "sw.js"))).resolves.toBeDefined();
});

it.each([
  { output: "configured", release: false },
  { output: "absolute override", release: true },
  { output: "relative override", release: false },
  { output: "output override", release: true },
])("finalizes $output assets and maps (release=$release)", async ({ output, release }) => {
  vi.stubEnv("OPENCLAW_CONTROL_UI_RELEASE_BUILD", release ? "1" : undefined);
  const config = createConfig();
  const configuredOutDir = outDir;
  if (output !== "configured") {
    outDir = path.join(root, "overridden-output");
    if (output === "output override") {
      setOutput(config, { dir: outDir });
    } else {
      config.build = {
        ...config.build,
        outDir: output === "relative override" ? path.relative(root, outDir) : outDir,
      };
    }
  }
  config.publicDir = fileURLToPath(new URL("../../public", import.meta.url));
  await writeRoot(
    "index.html",
    '<html><body><script>globalThis.fixtureBooted = true;</script><button>Load</button><script type="module" src="./main.js"></script></body></html>',
  );
  const { names: emitted, html, worker } = await buildOutput(config);
  expect(info).not.toHaveBeenCalled();
  if (output !== "configured") {
    await expect(fs.stat(configuredOutDir)).rejects.toMatchObject({ code: "ENOENT" });
  }

  const entry = emitted.find((name) => /^index-.*\.js$/u.test(name))!;
  const entryBytes = await readBytes(entry);
  for (const encoding of ["br", "gz"]) {
    const compressed = await readBytes(`${entry}.${encoding}`);
    expect(encoding === "br" ? brotliDecompressSync(compressed) : gunzipSync(compressed)).toEqual(
      entryBytes,
    );
  }
  const scripts = emitted.filter((name) => name.endsWith(".js"));
  expect(scripts.some((name) => emitted.includes(`${name}.map`))).toBe(true);
  for (const name of scripts) {
    expect((await readAsset(name)).includes("sourceMappingURL="), name).toBe(
      !release && emitted.includes(`${name}.map`),
    );
  }
  const embeddedBuildId = /const EMBEDDED_CACHE_VERSION = "([^"]+)"/u.exec(worker)?.[1];
  const buildInfo = readBuiltIdentity(html);
  expect(embeddedBuildId).toBe(buildInfo.buildId);

  const scriptTags = html.match(/<script\b[^>]*>/gu) ?? [];
  expect(scriptTags.length).toBeGreaterThan(0);
  for (const tag of scriptTags) {
    expect(tag).toMatch(/^<script data-cfasync="false"(?:\s|>)/u);
  }
  const cacheId = /data-openclaw-control-ui-build-id="([^"]+)"/u.exec(html)?.[1];
  expect(cacheId?.startsWith(`${buildInfo.buildId}-`)).toBe(true);
  const publicAssetVersion = cacheId?.slice(buildInfo.buildId.length + 1);
  expect(publicAssetVersion).toMatch(/^[a-f0-9]{64}$/u);
  const fonts = await fs.readdir(path.join(outDir, "fonts"));
  for (const fontCss of fonts.filter((name) => name.endsWith(".css"))) {
    const source = await fs.readFile(path.join(outDir, "fonts", fontCss), "utf8");
    const references = [...source.matchAll(/url\("([^"]+)"\)/gu)];
    expect(references.length).toBeGreaterThan(0);
    for (const [, reference] of references) {
      const fontUrl = new URL(
        reference!,
        `https://control.example/ui/fonts/${fontCss}?v=${publicAssetVersion}`,
      );
      expect(fontUrl.searchParams.get("v")).toBe(publicAssetVersion);
      expect(fontUrl.pathname).toMatch(/^\/ui\/fonts\/[^/]+\.woff2$/u);
      await expect(
        fs.stat(path.join(outDir, fontUrl.pathname.slice("/ui/".length))),
      ).resolves.toBeDefined();
    }
  }
  const webManifest: { start_url: string; icons: Array<{ src: string }> } = JSON.parse(
    await readOutput("manifest.webmanifest"),
  );
  expect(webManifest.start_url).toBe("./");
  for (const icon of webManifest.icons) {
    const iconUrl = new URL(icon.src, "https://control.example/ui/manifest.webmanifest");
    expect(iconUrl.searchParams.get("v")).toBe(publicAssetVersion);
    await expect(
      fs.stat(path.join(outDir, iconUrl.pathname.slice("/ui/".length))),
    ).resolves.toBeDefined();
  }
});

it("changes the public asset version after a same-commit rebuild without changing worker identity", async () => {
  const config = createConfig();
  const publicDir = path.join(root, "public");
  await fs.mkdir(publicDir);
  config.publicDir = publicDir;
  await writeRoot("index.html", '<html><script type="module" src="./main.js"></script></html>');
  let initialBuildId: string | undefined;
  const cacheIds: string[] = [];
  for (const title of ["First", "Second"]) {
    await fs.writeFile(path.join(publicDir, "favicon.svg"), `<svg><title>${title}</title></svg>`);
    const { html, worker } = await buildOutput(config);
    initialBuildId ??= readBuiltIdentity(html).buildId;
    const cacheId = /data-openclaw-control-ui-build-id="([^"]+)"/u.exec(html)?.[1];
    expect(cacheId).toBeDefined();
    cacheIds.push(cacheId!);
    expect(/const EMBEDDED_CACHE_VERSION = "([^"]+)"/u.exec(worker)?.[1]).toBe(initialBuildId);
  }
  expect(cacheIds[0]).not.toBe(cacheIds[1]);
});

it("does not count an asset or report completion when its second sidecar write fails", async () => {
  const config = createConfig("info");
  const writeFileSync = fsSync.writeFileSync;
  vi.spyOn(fsSync, "writeFileSync").mockImplementation((file, ...args) => {
    if (String(file).endsWith(".gz")) {
      throw new Error("synthetic gzip write failure");
    }
    writeFileSync(file, ...args);
  });

  await expect(build(config)).rejects.toThrow("synthetic gzip write failure");

  const output = info.mock.calls.flat().join("\n");
  expect(output).toContain("Control UI precompression: starting");
  expect(output).not.toMatch(/\d+ assets|precompression complete|built in/u);
  const emitted = await assetNames();
  const startedAssets = emitted.filter((name) => name.endsWith(".br")).length;
  expect(startedAssets).toBeGreaterThan(0);
  expect(startedAssets).toBeLessThanOrEqual(4);
  expect(emitted.filter((name) => name.endsWith(".gz"))).toHaveLength(0);
  await missingOutput("sw.js");
});

it("consolidates shared boot without pulling in the chat route or optional panels", () => {
  const sharedGroup = controlUiCodeSplitting.groups.find(
    (group) => group.name === "control-ui-boot-shared",
  );
  expect(sharedGroup).toMatchObject({ includeDependenciesRecursively: true });
  const bootGroup = sharedGroup as {
    test: (id: string) => boolean;
  };
  const repoRoot = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
  expect(bootGroup.test(`${repoRoot}/ui/src/components/app-sidebar.tsx`)).toBe(true);
  expect(bootGroup.test(`${repoRoot}/ui/src/lib/chat/composer-draft-store.ts`)).toBe(true);
  expect(bootGroup.test(`${repoRoot}/ui/src/lib/chat/composer-draft-store.runtime.ts`)).toBe(false);
  expect(
    bootGroup.test(`${repoRoot}/ui/src/components/app-sidebar-narration-subscriptions.ts`),
  ).toBe(true);
  expect(bootGroup.test(`${repoRoot}/ui/src/components/app-sidebar-session-narration.ts`)).toBe(
    false,
  );
  expect(bootGroup.test(`${repoRoot}/ui/src/lib/model-provider-auth-label.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/chat/chat-page.tsx`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/cron/cron-page.tsx`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/plugins/plugins-page.tsx`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/chat/chat-view.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/styles/chat.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/components/assistant-panel-content-solid.tsx`)).toBe(
    false,
  );
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/debug/debug-overlay-state.ts`)).toBe(true);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/debug/debug-overlay-content.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/debug/debug-overlay.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/debug/debug-overlay-frame.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/ui/src/pages/debug/debug-overlay-loading.ts`)).toBe(false);
  expect(bootGroup.test(`${repoRoot}/node_modules/ghostty-web/dist/index.js`)).toBe(false);
});

it("derives stable manifest keys across pnpm layouts and platforms", () => {
  expect(
    controlUiBootManifestKey(
      "/repo/node_modules/.pnpm/nanoid@5.0.0/node_modules/nanoid/index.browser.js",
    ),
  ).toBe("node_modules/nanoid/index.browser.js");
  expect(
    controlUiBootManifestKey(
      "/repo/node_modules/@example/control/node_modules/nanoid/index.browser.js",
    ),
  ).toBe("node_modules/nanoid/index.browser.js");
  expect(controlUiBootManifestKey("/repo/ui/src/main.ts?html-proxy&index=0.js")).not.toContain("?");
  expect(controlUiBootManifestKey(String.raw`C:\repo\node_modules\nanoid\index.browser.js`)).toBe(
    "node_modules/nanoid/index.browser.js",
  );
});
