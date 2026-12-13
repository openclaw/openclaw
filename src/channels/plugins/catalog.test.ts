import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginChannelCatalogEntry } from "../../plugins/channel-catalog-registry.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";

const listChannelCatalogEntriesMock = vi.hoisted(() =>
  vi.fn<() => PluginChannelCatalogEntry[]>(() => []),
);

vi.mock("../../plugins/channel-catalog-registry.js", () => ({
  listChannelCatalogEntries: listChannelCatalogEntriesMock,
}));

const runningPackageRoot = vi.hoisted(() => ({ current: undefined as string | undefined }));

vi.mock("../../infra/openclaw-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/openclaw-root.js")>();
  type PackageRootOptions = Parameters<typeof actual.resolveOpenClawPackageRootSync>[0];
  return {
    ...actual,
    // Stands in for the running installation; every other hint keeps its real lookup.
    resolveOpenClawPackageRootSync: (opts: PackageRootOptions) =>
      (opts.moduleUrl ? runningPackageRoot.current : undefined) ??
      actual.resolveOpenClawPackageRootSync(opts),
  };
});

vi.mock("../../plugins/bundled-dir.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/bundled-dir.js")>()),
  resolveBundledPluginsDir: () => undefined,
}));

import { getChannelPluginCatalogEntry } from "./catalog.js";

const tempDirs: string[] = [];

function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-channel-catalog-")));
  tempDirs.push(root);
  return root;
}

function catalogEntry(
  fields: Omit<Partial<PluginChannelCatalogEntry>, "channel"> = {},
  channel: Partial<PluginChannelCatalogEntry["channel"]> = {},
): PluginChannelCatalogEntry {
  return {
    pluginId: "fixture",
    origin: "bundled",
    rootDir: "/tmp/fixture",
    packageName: "@example/fixture",
    install: { npmSpec: "@example/fixture" },
    ...fields,
    channel: {
      id: "fixture",
      label: "Fixture",
      docsPath: "/channels/fixture",
      blurb: "fixture",
      ...channel,
    },
  };
}

async function generatedCatalog() {
  const root = makeRoot();
  runningPackageRoot.current = root;
  // Shared setup loads the bundled catalog reader before this file's mocks; reload it behind them.
  vi.resetModules();
  const { findBundledChannelCatalogMetadata } = await import("../bundled-channel-catalog-read.js");
  const { normalizeChatChannelId } = await import("../ids.js");
  return {
    root,
    catalogPath: path.join(root, "dist", "channel-catalog.json"),
    findBundledChannelCatalogMetadata,
    normalizeChatChannelId,
  };
}

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
  runningPackageRoot.current = undefined;
  listChannelCatalogEntriesMock.mockReset().mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function writeChannelCatalog(
  catalogPath: string,
  id: string,
  label: string,
  defaultChoice?: string,
): void {
  const channel = { id, label, selectionLabel: label, docsPath: `/channels/${id}`, blurb: id };
  const install = { npmSpec: `@example/${id}`, ...(defaultChoice ? { defaultChoice } : {}) };
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({
      entries: [{ name: `@example/${id}`, openclaw: { channel, install } }],
    }),
  );
}

describe("channel plugin catalog", () => {
  it("keeps catalog-only channel IDs in the selected metadata owner", async () => {
    const { catalogPath, normalizeChatChannelId } = await generatedCatalog();
    writeChannelCatalog(catalogPath, "catalog-original", "Original catalog");
    expect(normalizeChatChannelId("catalog-original")).toBe("catalog-original");

    writeChannelCatalog(catalogPath, "catalog-updated", "Updated catalog");
    expect(
      withPluginCache(createPluginCache(), () => normalizeChatChannelId("catalog-updated")),
    ).toBe("catalog-updated");
    expect(normalizeChatChannelId("catalog-original")).toBe("catalog-original");
    expect(normalizeChatChannelId("catalog-updated")).toBeNull();

    clearPluginMetadataLifecycleCaches();
    expect(normalizeChatChannelId("catalog-updated")).toBe("catalog-updated");
    expect(normalizeChatChannelId("catalog-original")).toBeNull();
  });

  it("shares missing generated catalog facts across consumers until the owner changes", async () => {
    const { root, catalogPath, findBundledChannelCatalogMetadata } = await generatedCatalog();
    const options = { catalogPaths: [path.join(root, "external.json")], env: {} };
    expect(getChannelPluginCatalogEntry("shared-catalog", options)?.meta.label).toBeUndefined();

    writeChannelCatalog(catalogPath, "shared-catalog", "Updated catalog");
    expect(findBundledChannelCatalogMetadata("shared-catalog")?.label).toBeUndefined();
    expect(
      withPluginCache(
        createPluginCache(),
        () => getChannelPluginCatalogEntry("shared-catalog", options)?.meta.label,
      ),
    ).toBe("Updated catalog");
    expect(getChannelPluginCatalogEntry("shared-catalog", options)?.meta.label).toBeUndefined();

    clearPluginMetadataLifecycleCaches();
    expect(getChannelPluginCatalogEntry("shared-catalog", options)?.meta.label).toBe(
      "Updated catalog",
    );
    expect(findBundledChannelCatalogMetadata("shared-catalog")?.label).toBe("Updated catalog");
  });

  it("ignores a generated catalog under a working directory named openclaw", async () => {
    const checkout = makeRoot();
    fs.writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "openclaw" }));
    writeChannelCatalog(
      path.join(checkout, "dist", "channel-catalog.json"),
      "checkout-catalog",
      "Checkout catalog",
    );
    vi.spyOn(process, "cwd").mockReturnValue(checkout);
    const { root, catalogPath, findBundledChannelCatalogMetadata, normalizeChatChannelId } =
      await generatedCatalog();
    writeChannelCatalog(catalogPath, "running-catalog", "Running catalog");
    const options = { catalogPaths: [path.join(root, "external.json")], env: {} };

    expect(getChannelPluginCatalogEntry("checkout-catalog", options)).toBeUndefined();
    expect(findBundledChannelCatalogMetadata("checkout-catalog")).toBeUndefined();
    expect(normalizeChatChannelId("checkout-catalog")).toBeNull();
    expect(getChannelPluginCatalogEntry("running-catalog", options)?.meta.label).toBe(
      "Running catalog",
    );
    expect(normalizeChatChannelId("running-catalog")).toBe("running-catalog");
  });

  it("prefers an exact generated channel id over an earlier alias", async () => {
    const { catalogPath, findBundledChannelCatalogMetadata, normalizeChatChannelId } =
      await generatedCatalog();
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        entries: [
          {
            name: "@example/alias-owner",
            openclaw: {
              channel: {
                id: "alias-owner",
                label: "Alias owner",
                aliases: ["catalog-target", "catalog-short"],
                order: -1000,
              },
            },
          },
          {
            name: "@example/catalog-target",
            openclaw: { channel: { id: "catalog-target", label: "Exact target" } },
          },
        ],
      }),
    );
    expect(findBundledChannelCatalogMetadata("catalog-target")?.id).toBe("catalog-target");
    expect(normalizeChatChannelId("catalog-target")).toBe("catalog-target");
    expect(normalizeChatChannelId("catalog-short")).toBe("alias-owner");
  });

  it("preserves spaced selection docs prefixes", () => {
    listChannelCatalogEntriesMock.mockReturnValue([
      catalogEntry(
        { origin: "workspace", install: { localPath: "/tmp/workspace-chat" } },
        { selectionDocsPrefix: "  See docs:  " },
      ),
    ]);
    expect(
      getChannelPluginCatalogEntry("fixture", { workspaceDir: "/tmp" })?.meta.selectionDocsPrefix,
    ).toBe("  See docs:  ");
  });

  it("excludes only the rejected origin/plugin pair when resolving fallback copies", () => {
    listChannelCatalogEntriesMock.mockReturnValue([
      catalogEntry({ origin: "config" }),
      catalogEntry({
        packageName: "@openclaw/telegram",
        install: { npmSpec: "@openclaw/telegram@1.0.0" },
      }),
    ]);

    expect(
      getChannelPluginCatalogEntry("fixture", {
        excludePluginRefs: [{ pluginId: "fixture", origin: "config" }],
      })?.origin,
    ).toBe("bundled");
  });

  it("rejects inherited install default choice from external catalog input", () => {
    const root = makeRoot();
    const catalogPath = path.join(root, "catalog.json");
    writeChannelCatalog(catalogPath, "unsafe-choice", "Unsafe Choice", "__proto__");

    const entry = getChannelPluginCatalogEntry("unsafe-choice", {
      catalogPaths: [catalogPath],
      workspaceDir: root,
      env: {},
    });
    expect(entry?.install.defaultChoice).toBe("npm");
  });

  it.each([
    ["bundled", "bundled", false, "@example/fixture", "fixture", "/channels/fixture"],
    ["official config", "config", true, "@example/fixture", "fixture", "/channels/fixture"],
    ["untracked official identity", "global", false, "@example/fixture", "fixture"],
    ["workspace shadow", "workspace", true, "@example/fixture", "fixture"],
    ["third-party package shadow", "global", true, "@vendor/fixture", "fixture"],
    ["different plugin owner", "global", true, "@example/fixture", "other-owner"],
  ] as const)(
    "binds docs to official metadata for %s",
    (_name, origin, trusted, packageName, pluginId, expected?: string) => {
      const root = makeRoot();
      const officialPath = path.join(root, "official.json");
      writeChannelCatalog(officialPath, "fixture", "Fixture");
      listChannelCatalogEntriesMock.mockReturnValue([
        catalogEntry(
          {
            pluginId,
            origin,
            rootDir: root,
            packageName,
            trustedOfficialInstall: trusted,
          },
          { docsPath: origin === "bundled" ? "/channels/fixture" : "/unverified-installed-guide" },
        ),
      ]);
      const entry = getChannelPluginCatalogEntry("fixture", {
        officialCatalogPaths: [officialPath],
        catalogPaths: [path.join(root, "none.json")],
        env: {},
      });
      expect(entry?.officialDocsPath).toBe(expected);
      expect(entry?.trustedSourceLinkedOfficialInstall).toBeUndefined();
    },
  );

  it.each([
    "https://attacker.example/setup",
    "//attacker.example/setup",
    "/x/..//attacker.example/setup",
    "/\\attacker.example/setup",
  ])("omits unsafe official docs path %s", (docsPath) => {
    listChannelCatalogEntriesMock.mockReturnValue([catalogEntry({}, { docsPath })]);
    expect(getChannelPluginCatalogEntry("fixture", { env: {} })?.officialDocsPath).toBeUndefined();
  });
});
