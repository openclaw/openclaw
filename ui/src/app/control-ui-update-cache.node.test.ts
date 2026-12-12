// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.ts";
import { controlUiUpdateCachePlugins } from "../../config/control-ui-update-cache.ts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps updated imports cache-stable without reusing changed immutable assets", async () => {
  const root = tempDirs.make("control-ui-update-cache-");
  async function fixture(
    options: {
      leaf?: number;
      color?: string;
      extraCss?: boolean;
      cssCodeSplit?: boolean;
      runtimeEdition?: number;
      base?: string;
    } = {},
  ) {
    const files = {
      "index.html":
        '<html><head><script>globalThis.preloadLocale = true;</script></head><body><script type="module" src="./entry.js"></script></body></html>',
      "entry.js":
        'import { load } from "./connection.js"; globalThis.loadLeaf = load; globalThis.loadLocale = () => import("./locale.js");',
      "connection.js": 'export const load = () => import("./leaf.js");',
      "leaf.js": `${options.extraCss ? 'import "./extra.css";' : ""} import "./leaf.css"; export const value = ${options.leaf ?? 1};`,
      "leaf.css": `body { color: ${options.color ?? "red"}; }`,
      "extra.css": "body { background: blue; }",
      "locale.js": 'export const greeting = "hello";',
    };
    await Promise.all(
      Object.entries(files).map(([name, source]) => fs.writeFile(path.join(root, name), source)),
    );
    const result = await build({
      root,
      base: options.base ?? "./",
      configFile: false,
      publicDir: false,
      logLevel: "silent",
      plugins: [
        {
          name: "fixture-runtime-edition",
          enforce: "pre",
          renderChunk(code, chunk) {
            return chunk.name === "rolldown-runtime"
              ? {
                  code: `${code}\nglobalThis.fixtureRuntimeEdition=${options.runtimeEdition ?? 1};`,
                  map: null,
                }
              : null;
          },
        },
        ...controlUiUpdateCachePlugins(),
      ],
      build: {
        write: false,
        cssCodeSplit: options.cssCodeSplit,
        modulePreload: { polyfill: false },
        rolldownOptions: {
          preserveEntrySignatures: "allow-extension",
          output: {
            strictExecutionOrder: true,
            codeSplitting: {
              groups: [
                {
                  name: "control-ui-connection",
                  test: /\/connection\.js$/u,
                  includeDependenciesRecursively: false,
                },
                {
                  name: "control-ui-boot-shared",
                  test: /\/leaf\.js$/u,
                  includeDependenciesRecursively: false,
                },
              ],
            },
          },
        },
      },
    });
    if (Array.isArray(result) || !("output" in result)) {
      throw new Error("Expected one fixture build");
    }
    const chunks = result.output.filter((item) => item.type === "chunk");
    const html = result.output.find((item) => item.fileName === "index.html");
    if (html?.type !== "asset") {
      throw new Error("Expected fixture HTML");
    }
    const encoded = /<script\b[^>]*type="importmap"[^>]*>(.*?)<\/script>/su.exec(
      String(html.source),
    )?.[1];
    if (!encoded) {
      throw new Error("Expected production import map");
    }
    const imports: Record<string, string> = JSON.parse(encoded).imports;
    expect(String(html.source).indexOf('type="importmap"')).toBeLessThan(
      String(html.source).indexOf("globalThis.preloadLocale"),
    );
    const entry = chunks.find((chunk) => chunk.isEntry);
    const connection = chunks.find((chunk) => chunk.name === "control-ui-connection");
    const locale = chunks.find((chunk) => chunk.moduleIds.includes(path.join(root, "locale.js")));
    if (!entry || !connection || !locale) {
      throw new Error("Expected fixture chunks");
    }
    return { chunks, imports, entry, connection, locale };
  }

  const original = await fixture();
  const leaf = await fixture({ leaf: 2 });
  const css = await fixture({ color: "green" });
  const expanded = await fixture({ extraCss: true });
  const extraction = await fixture({ cssCodeSplit: false });
  const runtime = await fixture({ runtimeEdition: 2 });
  const rooted = await fixture({ base: "/control/" });
  // Deep-linked documents must resolve the same aliases as imports inside /assets/.
  for (const [alias, target] of Object.entries(rooted.imports)) {
    expect(alias).toMatch(/^\/control\/assets\//u);
    expect(target).toMatch(/^\/control\/assets\//u);
    expect(new URL(alias, "https://example.test/control/settings/agents").pathname).toBe(alias);
  }

  for (const changed of [leaf, css]) {
    expect(changed.entry.fileName).toBe(original.entry.fileName);
    expect(changed.entry.code).toBe(original.entry.code);
    expect(changed.connection.fileName).toBe(original.connection.fileName);
    expect(changed.connection.code).toBe(original.connection.code);
  }
  const cssEntry = Object.entries(css.imports).find(([, value]) => value.endsWith(".css"));
  expect(cssEntry).toBeDefined();
  expect(css.connection.code).toContain(path.posix.basename(cssEntry![0]));
  expect(css.imports).not.toEqual(original.imports);
  expect(expanded.locale.fileName).toBe(original.locale.fileName);
  expect(expanded.locale.code).toBe(original.locale.code);
  expect(Object.values(runtime.imports).some((file) => file.includes("rolldown-runtime"))).toBe(
    false,
  );
  expect(runtime.connection.fileName).not.toBe(original.connection.fileName);

  // A collision would poison the immutable browser cache even when a reload works.
  const builds = [original, leaf, css, expanded, extraction, runtime];
  for (const before of builds) {
    for (const after of builds) {
      const byName = new Map(before.chunks.map((chunk) => [chunk.fileName, chunk.code]));
      for (const chunk of after.chunks) {
        if (byName.has(chunk.fileName)) {
          expect(chunk.code).toBe(byName.get(chunk.fileName));
        }
      }
    }
  }
});

it("builds hoisted installs that nest one package version under several dependents", async () => {
  // Hoisted linking copies one version under each dependent; Vite bundles each copy.
  const root = tempDirs.make("control-ui-update-cache-hoisted-");
  const files: Record<string, string> = {
    "index.html": '<script type="module" src="./entry.js"></script>',
    "entry.js": 'import "a"; import "b";',
  };
  for (const dependent of ["a", "b"]) {
    files[`node_modules/${dependent}/index.js`] = 'import "dup";';
    files[`node_modules/${dependent}/node_modules/dup/index.js`] = "globalThis.dup = 1;";
  }
  for (const [name, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), source);
  }
  const plugins = controlUiUpdateCachePlugins();
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins,
    build: { write: false },
  });
  const output = Array.isArray(result) || !("output" in result) ? [] : result.output;
  const moduleIds = output.flatMap((item) => (item.type === "chunk" ? item.moduleIds : []));
  for (const dependent of ["a", "b"]) {
    expect(moduleIds).toContain(
      path.join(root, `node_modules/${dependent}/node_modules/dup/index.js`),
    );
  }
});

it("builds isolated installs that link two versions of one package", async () => {
  // pnpm links each dependent to its own virtual-store instance of the dependency.
  const root = tempDirs.make("control-ui-update-cache-isolated-");
  const files: Record<string, string> = {
    "index.html": '<script type="module" src="./entry.js"></script>',
    "entry.js": 'import "a"; import "b";',
  };
  const links: Record<string, string> = {};
  for (const [dependent, version] of [
    ["a", "1.0.0"],
    ["b", "2.0.0"],
  ] as const) {
    files[`node_modules/.pnpm/${dependent}@1.0.0/node_modules/${dependent}/index.js`] =
      'import "dup";';
    files[`node_modules/.pnpm/dup@${version}/node_modules/dup/index.js`] =
      `globalThis.dup${dependent} = "${version}";`;
    links[`node_modules/${dependent}`] = `.pnpm/${dependent}@1.0.0/node_modules/${dependent}`;
    links[`node_modules/.pnpm/${dependent}@1.0.0/node_modules/dup`] =
      `../../dup@${version}/node_modules/dup`;
  }
  for (const [name, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), source);
  }
  for (const [name, target] of Object.entries(links)) {
    await fs.symlink(target, path.join(root, name), "dir");
  }
  async function bundle() {
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: controlUiUpdateCachePlugins(),
      build: { write: false },
    });
    return Array.isArray(result) || !("output" in result) ? [] : result.output;
  }
  const output = await bundle();
  const moduleIds = output.flatMap((item) => (item.type === "chunk" ? item.moduleIds : []));
  for (const version of ["1.0.0", "2.0.0"]) {
    expect(moduleIds).toContain(
      path.join(root, `node_modules/.pnpm/dup@${version}/node_modules/dup/index.js`),
    );
  }
  const names = (items: typeof output) => items.map((item) => item.fileName).toSorted();
  expect(names(await bundle())).toEqual(names(output));
});
