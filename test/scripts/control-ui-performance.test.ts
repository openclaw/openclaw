import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { build } from "tsdown";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  collectControlUiPerformanceMetrics as collectMetrics,
  checkControlUiStartupAssets,
  formatControlUiPerformanceReport as formatReport,
} from "../../scripts/check-control-ui-performance.mts";
import { extractControlUiStartupAssetPaths as extractStartupAssets } from "../../ui/config/control-ui-startup-assets.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tsxImport = new URL("../../scripts/tsx.mjs", import.meta.url).href;
const performanceSources = [
  "scripts/check-control-ui-performance.mts",
  "ui/config/control-ui-startup-assets.ts",
  "ui/config/control-ui-asset-compression.ts",
  "ui/config/control-ui-gzip.ts",
  "ui/config/control-ui-chat-locale-preloads.ts",
  "src/gateway/control-ui-route-preloads.ts",
  "src/shared/non-packaged-plugin-dirs.ts",
  ...[
    "check-limits.mts",
    "control-ui-i18n-config.ts",
    "control-ui-i18n-config.json",
    "control-ui-module-attribution.mts",
    "control-ui-script-coverage.mts",
    "control-ui-optional-assets.ts",
    "record-shared.mjs",
    "regexp.mjs",
    "release-context.mjs",
    "release-version.mjs",
  ].map((name) => `scripts/lib/${name}`),
].map((file): [string, string] => [file, fs.readFileSync(path.resolve(file), "utf8")]);
function compileFixture(root: string, entry: string[], options: Parameters<typeof build>[0] = {}) {
  return build({
    config: false,
    cwd: root,
    root,
    entry,
    outDir: root,
    unbundle: true,
    format: "esm",
    platform: "node",
    dts: false,
    clean: false,
    treeshake: false,
    deps: { neverBundle: ["acorn", "pako", "libdeflate", "@openclaw/fs-safe"] },
    outExtensions: () => ({ js: ".js" }),
    outputOptions: { entryFileNames: "[name].js", chunkFileNames: "[name].js" },
    logLevel: "silent",
    ...options,
  });
}

describe("Control UI asset measurements", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const scriptName = "scripts/check-control-ui-performance.mts";
  const preparedFiles = new Map<string, string | Uint8Array>([
    ["package.json", '{"type":"module"}\n'],
    ["scripts/tsx.mjs", `await import(${JSON.stringify(tsxImport)});\n`],
    ...performanceSources,
  ]);
  const startupHtml =
    '<script type="module" src="./assets/index-a.js"></script>\n<link rel="stylesheet" href="./assets/index-c.css">\n';

  function writeAssetAt(assetsDir: string, file: string, raw: number, gzip = raw, brotli = gzip) {
    const assetPath = path.join(assetsDir, file);
    for (const [suffix, bytes] of [
      ["", raw],
      [".gz", gzip],
      [".br", brotli],
    ] as const) {
      fs.writeFileSync(`${assetPath}${suffix}`, Buffer.alloc(bytes));
    }
  }
  const preload = (file: string) => `<link rel="modulepreload" href="./assets/${file}">`;
  const routeTemplate = (route: string, links: string[]) =>
    `<template data-openclaw-route-preloads="${route}">${links.join("")}</template>`;
  function expectReportText(report: string, ...parts: string[]) {
    for (const part of parts) {
      expect(report).toContain(part);
    }
  }

  function runNode(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GITHUB_ACTIONS: "",
      GITHUB_STEP_SUMMARY: "",
      ...extraEnv,
    };
    delete env.TSX_DISABLE_CACHE;
    return spawnSync(process.execPath, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  function createDistFixture(distDir = tempDirs.make("openclaw-control-ui-performance-")) {
    const assetsDir = path.join(distDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const writeAsset = (file: string, raw: number, gzip = raw, brotli = gzip) =>
      writeAssetAt(assetsDir, file, raw, gzip, brotli);
    const writeHtml = (html = startupHtml) =>
      fs.writeFileSync(path.join(distDir, "index.html"), html);
    return { distDir, writeAsset, writeHtml };
  }

  function createStartupFixture() {
    const fixture = createDistFixture();
    fixture.writeHtml();
    fixture.writeAsset("index-a.js", 100, 40, 30);
    fixture.writeAsset("index-c.css", 50, 15, 12);
    return fixture;
  }

  function createCliFixture(startupCssGzipBytes = 15, deferredCssGzipBytes = 15) {
    const rootDir = tempDirs.make("openclaw-control-ui-assets-cli-");
    fs.mkdirSync(path.join(rootDir, "node_modules"));
    for (const dependency of [
      "node_modules/acorn",
      "ui/node_modules/pako",
      "ui/node_modules/libdeflate",
    ]) {
      fs.symlinkSync(
        fs.realpathSync(path.resolve(dependency)),
        path.join(rootDir, "node_modules", path.basename(dependency)),
        "junction",
      );
    }
    const { writeAsset, writeHtml } = createDistFixture(path.join(rootDir, "dist/control-ui"));
    writeHtml();
    for (const [file, raw, gzip, brotli] of [
      ["index-a.js", 100, 65, 50],
      ["index-c.css", 50, startupCssGzipBytes, 12],
      ["lazy-d.css", 50, deferredCssGzipBytes, 12],
    ] as const) {
      writeAsset(file, raw, gzip, brotli);
    }
    for (const [relative, contents] of preparedFiles) {
      const output = path.join(rootDir, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, contents);
    }
    const scriptPath = path.join(rootDir, scriptName);
    const run = (args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
      runNode([fs.realpathSync(scriptPath), ...args], rootDir, env);
    return { rootDir, run };
  }

  function jsonCli(
    fixture: ReturnType<typeof createCliFixture>,
    args: string[] = [],
    exitCode = 0,
    env: NodeJS.ProcessEnv = {},
  ) {
    const result = fixture.run(["--json", ...args], env);
    expect(result.status, result.stderr).toBe(exitCode);
    return JSON.parse(result.stdout);
  }

  it("attributes startup without requiring route preload templates", () => {
    const fixture = createCliFixture();
    const result = jsonCli(fixture, ["--module-attribution"]);
    expect(result.moduleAttribution.startup).toMatchObject({
      shippedGzipBytes: 65,
      missingSourceMaps: ["assets/index-a.js"],
    });
    expect(Object.keys(result.moduleAttribution)).toEqual(["startup"]);
  });

  beforeAll(async () => {
    const { rootDir } = createCliFixture();
    const { bundles } = await compileFixture(rootDir, [scriptName], { write: false });
    for (const bundle of bundles) {
      for (const output of bundle.chunks) {
        const content = output.type === "chunk" ? output.code : output.source;
        preparedFiles.set(output.fileName, content);
        if (output.fileName === "scripts/check-control-ui-performance.js") {
          preparedFiles.set(scriptName, content);
        }
      }
      await bundle[Symbol.asyncDispose]();
    }
  });

  it("extracts startup assets across relative and base-prefixed URLs", () => {
    expect(
      extractStartupAssets(`
        <script type="module" src="./assets/index-abc.js?build=1"></script>
        <link rel="modulepreload" href="/control/assets/runtime-def.js">
        <link rel="stylesheet" href="./assets/index-abc.css#theme">
        <script data-src="./assets/deferred.js"></script>
        <link rel="manifest" href="./manifest.webmanifest">
      `),
    ).toEqual(["assets/index-abc.css", "assets/index-abc.js", "assets/runtime-def.js"]);
  });

  it("measures inline document bytes alongside the external startup assets", () => {
    const { distDir } = createStartupFixture();
    const metrics = collectMetrics(distDir);
    expect(metrics.document).toEqual({
      rawBytes: Buffer.byteLength(startupHtml),
      gzipBytes: gzipSync(startupHtml).byteLength,
    });
  });

  it("counts identity bytes for each missing compression sidecar", () => {
    const { distDir } = createStartupFixture();
    fs.unlinkSync(path.join(distDir, "assets/index-a.js.gz"));
    fs.unlinkSync(path.join(distDir, "assets/index-c.css.br"));
    expect(collectMetrics(distDir).startup).toMatchObject({
      js: { rawBytes: 100, gzipBytes: 100, brotliBytes: 30 },
      css: { rawBytes: 50, gzipBytes: 15, brotliBytes: 50 },
    });
  });

  it("uses indexed gzip rather than stale sidecars for served and normalized sizes", () => {
    const { distDir } = createStartupFixture();
    const assets = path.join(distDir, "assets");
    const source = `import "./chunk-AbCd1234.js";${"console.log(1);".repeat(256)}`;
    fs.writeFileSync(path.join(assets, "chunk-AbCd1234.js"), "export {};");
    fs.writeFileSync(path.join(assets, "index-a.js"), source);
    fs.writeFileSync(path.join(assets, "gzip.list"), "assets/index-c.css");
    expect(collectMetrics(distDir).startup.js).toMatchObject({
      servedGzipBytes: source.length,
      gzipBytes: source.length,
    });
    fs.writeFileSync(path.join(assets, "gzip.list"), "assets/index-a.js");
    const indexed = collectMetrics(distDir).startup.js;
    fs.unlinkSync(path.join(assets, "index-a.js.gz"));
    expect(collectMetrics(distDir).startup.js).toEqual(indexed);
    expect(indexed.servedGzipBytes).toBeLessThan(source.length);
    expect(indexed.gzipBytes).toBeLessThan(source.length);
  });

  it("ignores generated asset renames but measures real code growth and reports served bytes", () => {
    const buildFixture = (hash: string, extra = "", sidecars = true) => {
      const { distDir, writeHtml } = createDistFixture();
      const entry = `index-${hash}.js`;
      const dependency = `runtime-outputxx.solid-${hash}.js`;
      const css = `index-${hash}.css`;
      writeHtml(
        `<script type="module" src="./assets/${entry}"></script><link rel="stylesheet" href="./assets/${css}">`,
      );
      for (const [name, source] of [
        [
          entry,
          `import "./${dependency}";const lazy = () => import("./${dependency}");console.log(lazy);${extra}`,
        ],
        [dependency, "console.log('runtime');"],
        [css, ":root{color:rebeccapurple}"],
      ] as const) {
        const file = path.join(distDir, "assets", name);
        fs.writeFileSync(file, source);
        if (!sidecars) {
          continue;
        }
        fs.writeFileSync(`${file}.gz`, gzipSync(source));
        fs.writeFileSync(
          `${file}.br`,
          brotliCompressSync(source, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
          }),
        );
      }
      return collectMetrics(distDir);
    };
    const base = buildFixture("AbC_d-12");
    const renamed = buildFixture("98ZYxWvu");
    expect(renamed.startup.js.gzipBytes).toBe(base.startup.js.gzipBytes);
    expect(renamed.startup.js.brotliBytes).toBe(base.startup.js.brotliBytes);
    expect(renamed.startup.js.rawBytes).toBe(base.startup.js.rawBytes);
    expect(renamed.startup.js.servedGzipBytes).not.toBe(base.startup.js.gzipBytes);
    expect(formatReport(renamed)).toContain(`served ${renamed.startup.js.servedGzipBytes} B gzip`);
    const digest = createHash("sha256").update("changed").digest("hex");
    const plugin = (prefix: string, revision: string, extra = "") => {
      const root = `${prefix}plugins/example/${revision}`;
      return buildFixture(
        "AbC_d-12",
        `const p={pluginId:"example",revision:"${revision}",bundledDistribution:{packageName:"demo",packageVersion:"1"},entry:"${root}/index.mjs",styles:["${root}/style.css"],imports:[]};${extra}`,
      ).startup.js;
    };
    for (const prefix of ["", "/assets/", "/openclaw/assets/", "https://cdn.example/assets/"]) {
      const original = plugin(prefix, "a".repeat(64));
      const revised = plugin(prefix, digest);
      expect(revised.gzipBytes).toBe(original.gzipBytes);
      expect(revised.brotliBytes).toBe(original.brotliBytes);
      expect(revised.servedGzipBytes).not.toBe(original.servedGzipBytes);
    }
    const sample = `{pluginId:"example",entry:"plugins/example/${digest}/index.mjs",styles:[],settingsViews:[]}`;
    for (const extra of [
      `const doc=\`${sample}\`;`,
      `/* ${sample} */`,
      `const text="${digest}";`,
      `const text="plugins/manual/${digest}/data.json";`,
      `const text="plugins/example/${digest}/index.mjs";`,
      `const doc={pluginId:"manual",entry:"x",help:"plugins/manual/${digest}/help.js",styles:[],settingsViews:[]};`,
      `const doc={pluginId:"manual",entry:formatExample("plugins/manual/${digest}/index.mjs"),styles:[],settingsViews:[]};`,
    ]) {
      const ordinary = (value: string) => plugin("", digest, value).gzipBytes;
      expect(ordinary(extra)).toBeGreaterThan(ordinary(extra.replace(digest, "0".repeat(64))));
    }
    const identity = buildFixture("87654321", "", false);
    expect(identity.startup.js.gzipBytes).toBe(base.startup.js.gzipBytes);
    expect(identity.startup.js.brotliBytes).toBe(base.startup.js.brotliBytes);
    expect(identity.startup.js.servedGzipBytes).toBe(identity.startup.js.rawBytes);
    const grown = buildFixture(
      "abcdefgh",
      `console.log(${JSON.stringify(Array.from({ length: 100 }, (_, i) => `value-${i}`).join(" "))});`,
    );
    expect(grown.startup.js.gzipBytes).toBeGreaterThan(base.startup.js.gzipBytes);
    expect(grown.startup.js.brotliBytes).toBeGreaterThan(base.startup.js.brotliBytes);
  });

  it("counts route boot preloads once without changing the initial-entry metrics", () => {
    const { distDir, writeAsset, writeHtml } = createDistFixture();
    writeHtml(
      startupHtml +
        preload("runtime-b.js") +
        routeTemplate("chat", [
          preload("runtime-b.js"),
          preload("chat-d.js"),
          '<link rel="stylesheet" href="./assets/chat-e.css">',
        ]) +
        routeTemplate("new", [preload("new-f.js")]),
    );
    writeAsset("index-a.js", 100, 40, 30);
    writeAsset("runtime-b.js", 80, 25, 20);
    writeAsset("chat-d.js", 200, 70, 55);
    writeAsset("index-c.css", 50, 15, 12);
    writeAsset("chat-e.css", 25, 10, 8);
    writeAsset("new-f.js", 150, 60, 45);
    writeAsset("lazy-g.js", 300, 90, 65);
    fs.writeFileSync(path.join(distDir, "assets/art.webp"), Buffer.alloc(17));

    const metrics = collectMetrics(distDir);

    expect(metrics).toMatchObject({
      startup: {
        js: { requests: 2, rawBytes: 180, gzipBytes: 65, brotliBytes: 50 },
        css: { gzipBytes: 15 },
      },
      routeBoot: {
        chat: {
          js: { requests: 3, rawBytes: 380, gzipBytes: 135, brotliBytes: 105 },
          css: { requests: 2, rawBytes: 75, gzipBytes: 25, brotliBytes: 20 },
        },
        new: {
          js: { requests: 3, rawBytes: 330, gzipBytes: 125, brotliBytes: 95 },
          css: { requests: 1, rawBytes: 50, gzipBytes: 15, brotliBytes: 12 },
        },
      },
      total: { js: { requests: 5, rawBytes: 830, gzipBytes: 285 } },
      largest: { js: { file: "assets/lazy-g.js" }, css: { file: "assets/index-c.css" } },
    });
    const report = formatReport(metrics);
    expectReportText(
      report,
      "startup CSS: 1 request",
      "chat boot JS: 3 requests, 135 B gzip",
      "70 B beyond initial-entry JS",
      "new boot JS: 3 requests, 125 B gzip",
      "chat boot CSS: 2 requests, 25 B gzip (25 B)",
      "1 beyond initial-entry CSS",
    );
  });

  it("rejects the renderer in route boot preloads", () => {
    const { distDir, writeAsset, writeHtml } = createStartupFixture();
    writeHtml(startupHtml + routeTemplate("chat", [preload("pele.min-a.js")]));
    writeAsset("lazy-b.js", 200, 70, 55);
    writeAsset("pele.min-a.js", 200, 200_000, 100);
    const metrics = collectMetrics(distDir);
    expect(() => checkControlUiStartupAssets(metrics)).toThrow("pele.min-a.js");
    expect(metrics.total.js.gzipBytes).toBe(200_110);
    expect(metrics.largest.js.file).toBe("assets/lazy-b.js");
    expect(formatReport(metrics)).toContain("isolated Mermaid JS:");
  });
});
