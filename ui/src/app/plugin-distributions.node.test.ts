// @vitest-environment node
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build, createServer, type Plugin } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { controlUiPluginDistributionsPlugin } from "../../config/control-ui-plugin-distributions.ts";
import { extractControlUiStartupAssetPaths } from "../../config/control-ui-startup-assets.ts";
import controlUiViteConfig from "../../vite.config.ts";

let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "plugin-distribution-build-")));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const readText = (...parts: string[]) => fs.readFile(path.join(...parts), "utf8");
const at = (...parts: string[]) => path.join(root, ...parts);
const revision = "090b805b36a98a3aaaba33328b9e0219d830d2e7f40a70a034994ecb26392bd1";
const viteOptions = {
  configFile: false as const,
  publicDir: false as const,
  logLevel: "silent" as const,
};

async function writeFiles(directory: string, files: Record<string, string | object>) {
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof value === "string" ? value : JSON.stringify(value));
  }
}

async function sourcePlugin(id: string, manifest: object, browser?: string) {
  await writeFiles(at("extensions", id), {
    "package.json": {
      name: `@openclaw/${id}`,
      ...(browser ? { version: "1.0.0", type: "module" } : {}),
      openclaw: { extensions: ["./index.ts"], controlUi: "./browser.ts" },
    },
    "openclaw.plugin.json": manifest,
    "index.ts": "export default {};",
    ...(browser ? { "browser.ts": browser } : {}),
  });
}

async function fixture() {
  const files = [
    ["chunk-1.js", "export const message = 'Deferred Workboard';"],
    ["index.css", ".workboard { color: green; }"],
    ["index.js", "export default { id: 'workboard', load: () => import('./chunk-1.js') };"],
    ["large.js", `export const message = "${"Large workboard asset ".repeat(800)}";`],
    ["small.css", ".workboard { color: green; }\n".repeat(8)],
  ] as const;
  const hash = createHash("sha256");
  for (const [name, body] of files) {
    hash.update(`${name}\0${Buffer.byteLength(body)}\0`).update(body);
  }
  const generation = `dist/control-ui/${hash.digest("hex")}`;
  const pluginRoot = path.join(root, "dist/extensions/workboard");
  await writeFiles(pluginRoot, {
    ...Object.fromEntries(files.map(([name, body]) => [`${generation}/${name}`, body])),
    "package.json": { name: "@openclaw/workboard", version: "1.0.0" },
    "openclaw.plugin.json": {
      id: "  workboard  ",
      configSchema: { type: "object" },
      uiCapabilities: ["page", "page"],
      controlUi: { entry: `${generation}/index.js`, styles: [`${generation}/index.css`] },
    },
  });
  await writeFiles(root, {
    "ui/src/plugins/control-ui-distribution.ts": "export const controlUiPluginDistributions = [];",
    "index.html": '<script type="module" src="./main.js"></script>',
    "main.js":
      'import { controlUiPluginDistributions } from "./ui/src/plugins/control-ui-distribution.ts"; globalThis.distributions = controlUiPluginDistributions;',
  });
  return { files, generation, pluginRoot };
}

async function compile(inputs = new Set<string>()) {
  const config = controlUiViteConfig({ command: "build" });
  return build({
    ...config,
    root,
    ...viteOptions,
    build: { ...config.build, outDir: at("ui-output") },
    plugins: (config.plugins as Plugin[]).map((plugin) =>
      plugin.name === "control-ui-plugin-distributions"
        ? controlUiPluginDistributionsPlugin(root, inputs)
        : plugin,
    ),
  });
}

it("publishes the complete immutable generation with only useful eligible sidecars", async () => {
  const { files, pluginRoot, generation } = await fixture();
  const inputs = new Set<string>();
  await compile(inputs);
  const output = at("ui-output/assets/plugins/workboard");
  const revisions = await fs.readdir(output);
  // The inventory must retain the existing catalog's declaration/capability/byte hash.
  expect(revisions).toEqual([revision]);
  for (const [name, body] of files) {
    const target = path.join(output, revisions[0]!, name);
    expect(await readText(target)).toBe(body);
    for (const extension of ["br", "gz"]) {
      const compressed =
        name === "large.js" || name === "small.css" || (name === "index.js" && extension === "br");
      const sidecar = `${target}.${extension}`;
      if (!compressed) {
        await expect(fs.stat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
        continue;
      }
      const encoded = await fs.readFile(sidecar);
      expect(encoded.byteLength).toBeLessThan(Buffer.byteLength(body));
      expect(
        (extension === "br" ? brotliDecompressSync(encoded) : gunzipSync(encoded)).toString(),
      ).toBe(body);
    }
    expect(inputs.has(path.join(pluginRoot, generation, name))).toBe(true);
  }
  expect(inputs.has(path.join(pluginRoot, "package.json"))).toBe(true);
  expect(inputs.has(path.join(pluginRoot, "openclaw.plugin.json"))).toBe(true);
  const assets = at("ui-output/assets");
  const source = (
    await Promise.all(
      (await fs.readdir(assets))
        .filter((name) => name.endsWith(".js"))
        .map((name) => readText(assets, name)),
    )
  ).join("\n");
  expect(source).toContain("@openclaw/workboard");
  expect(source).toContain(revisions[0]);
  expect(source).toContain("import.meta.url");
  expect(source).not.toContain("ROLLUP_FILE_URL");
});

it("invalidates packaged revisions when only the panel artwork changes", async () => {
  const { pluginRoot } = await fixture();
  const manifestPath = path.join(pluginRoot, "openclaw.plugin.json");
  const manifest = JSON.parse(await readText(manifestPath));
  manifest.controlUi.panelIcon = "panel.svg";
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const iconPath = path.join(pluginRoot, "panel.svg");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>';
  await fs.writeFile(iconPath, svg);
  const inputs = new Set<string>();
  await compile(inputs);
  const output = at("ui-output/assets/plugins/workboard");
  const first = await fs.readdir(output);
  await fs.writeFile(iconPath, svg.replace('r="8"', 'r="4"'));
  await compile();
  expect(await fs.readdir(output)).not.toEqual(first);
  expect(inputs.has(iconPath)).toBe(true);
});

it.each(["missing", "changed"])("rejects a generation with a %s deferred chunk", async (kind) => {
  const { pluginRoot, generation } = await fixture();
  const chunk = path.join(pluginRoot, generation, "chunk-1.js");
  if (kind === "missing") {
    await fs.rm(chunk);
  } else {
    await fs.writeFile(chunk, "export const message = 'Changed Workboard';");
  }
  await expect(compile()).rejects.toThrow(/generation|assets|incomplete/iu);
});

it("keeps standalone UI builds without packaged plugins available", async () => {
  await fixture();
  await fs.rm(at("dist"), { recursive: true });
  await expect(compile()).resolves.toBeDefined();
  await expect(fs.stat(at("ui-output/assets/plugins"))).rejects.toThrow();
});

it("rejects a full build whose promised packaged plugin is absent", async () => {
  await fixture();
  await writeFiles(root, { "package.json": { name: "openclaw" } });
  await sourcePlugin("workboard", { id: "workboard" });
  await fs.rm(at("dist"), { recursive: true });
  vi.stubEnv("OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS", "1");
  await expect(compile()).rejects.toThrow("Missing packaged native UI assets for workboard");
});

it("serves the same validated generation and inventory from the development server", async () => {
  const { files } = await fixture();
  const server = await createServer({
    root,
    ...viteOptions,
    server: { host: "127.0.0.1", port: 0 },
    plugins: [controlUiPluginDistributionsPlugin(root, new Set())],
  });
  try {
    await server.listen();
    const url = server.resolvedUrls!.local[0]!;
    const inventory = await (
      await fetch(new URL("ui/src/plugins/control-ui-distribution.ts", url))
    ).text();
    const prefix = inventory.match(/\/assets\/plugins\/workboard\/[a-f0-9]{64}\//u)?.[0];
    expect(prefix).toBe(`/assets/plugins/workboard/${revision}/`);
    for (const [name, body] of files) {
      const response = await fetch(new URL(`${prefix}${name}`, url));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        name.endsWith(".css") ? "text/css" : "javascript",
      );
      expect(await response.text()).toBe(body);
    }
  } finally {
    await server.close();
  }
});

it("builds bundled and root-excluded source Settings assets while preserving sibling distributions", async () => {
  vi.stubEnv("OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS", "1");
  const { pluginRoot, files, generation } = await fixture();
  await writeFiles(at("extensions/manifest-only"), {
    "openclaw.plugin.json": { id: "manifest-only" },
  });
  await fs.symlink(
    fileURLToPath(new URL("../../../node_modules", import.meta.url)),
    at("node_modules"),
    "junction",
  );
  await writeFiles(root, {
    "package.json": {
      name: "openclaw",
      type: "module",
      files: ["!dist/extensions/channel-settings-fixture/**"],
    },
  });
  const settings = [
    { id: "memory-settings-fixture", placement: { section: "memory", panel: "overview" } },
    {
      id: "channel-settings-fixture",
      placement: { section: "channels", panel: "detail", channelId: "custom" },
    },
  ].map(({ id, placement }) => ({
    id,
    manifest: {
      id,
      ...(placement.section === "channels" ? { channels: [placement.channelId] } : {}),
      controlUi: {
        activation: "settings-only",
        entry: "dist/control-ui/source/index.js",
        settingsViews: [
          { ...placement, settings: { [`plugin.${id}.example`]: { label: "Example" } } },
        ],
      },
    },
  }));
  for (const { id, manifest } of settings) {
    await sourcePlugin(id, manifest, `export default { pluginId: "${id}", settingsViews: [] };\n`);
  }
  await compile();
  // Chat matches ordinary Gateway activations before Settings opens.
  const boot = await Promise.all(
    extractControlUiStartupAssetPaths(await readText(at("ui-output/index.html"))).map((file) =>
      readText(at("ui-output", file)),
    ),
  );
  expect(boot.join("\n")).toContain("@openclaw/workboard");
  for (const { id, manifest } of settings) {
    expect(boot.join("\n")).not.toContain(id);
    const packaged = JSON.parse(await readText(at("dist/extensions", id, "openclaw.plugin.json")));
    expect(packaged.controlUi.settingsViews).toEqual(manifest.controlUi.settingsViews);
    expect(packaged.controlUi.activation).toBe("settings-only");
    expect(await fs.readdir(at("ui-output/assets/plugins", id))).toHaveLength(1);
    expect(await readText(at("extensions", id, "openclaw.plugin.json"))).toBe(
      JSON.stringify(manifest),
    );
  }
  for (const [name, body] of files) {
    expect(await readText(pluginRoot, generation, name)).toBe(body);
  }
  expect(JSON.parse(await readText(pluginRoot, "package.json")).name).toBe("@openclaw/workboard");
});

it("leaves the Labs-owned Access island to the flag-gated Gateway catalog", async () => {
  const { pluginRoot, generation } = await fixture();
  await fs.writeFile(
    path.join(pluginRoot, "openclaw.plugin.json"),
    JSON.stringify({
      id: "openclaw-id-access",
      configSchema: { type: "object" },
      controlUi: { entry: `${generation}/index.js`, styles: [`${generation}/index.css`] },
    }),
  );
  await compile();
  await expect(fs.stat(at("ui-output/assets/plugins/openclaw-id-access"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("wires host-injected runtime merging when control-ui-hosted-plugins.ts is present", async () => {
  await fixture();
  await writeFiles(root, {
    "ui/src/plugins/control-ui-hosted-plugins.ts": [
      "export function mergeHostedPluginDistributions(entries) { return entries; }",
      "export function mergeHostedSettingsDistributions(entries) { return entries; }",
    ].join("\n"),
    "ui/src/plugins/control-ui-settings-distribution.ts":
      "export const controlUiSettingsDistributions = [];",
  });
  const server = await createServer({
    root,
    ...viteOptions,
    server: { host: "127.0.0.1", port: 0 },
    plugins: [controlUiPluginDistributionsPlugin(root, new Set())],
  });
  try {
    await server.listen();
    const url = server.resolvedUrls!.local[0]!;
    const runtimeInventory = await (
      await fetch(new URL("ui/src/plugins/control-ui-distribution.ts", url))
    ).text();
    const settingsInventory = await (
      await fetch(new URL("ui/src/plugins/control-ui-settings-distribution.ts", url))
    ).text();
    expect(runtimeInventory).toContain("controlUiPluginDistributions");
    expect(settingsInventory).toContain("mergeHostedSettingsDistributions");
  } finally {
    await server.close();
  }
});
