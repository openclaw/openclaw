import { afterEach, describe, expect, it } from "vitest";
import {
  hydrateHostedPluginDistributions,
  mergeHostedPluginDistributions,
  mergeHostedSettingsDistributions,
  readHostedPluginDistributions,
} from "./control-ui-hosted-plugins.ts";

describe("control-ui-hosted-plugins", () => {
  const rev = "a".repeat(64);
  const nextRev = "b".repeat(64);

  afterEach(() => {
    document.documentElement.removeAttribute("data-openclaw-hosted-plugins");
  });

  it("parses valid same-origin host-injected distributions and replaces bundled entries only on exact identity match", () => {
    const pkg = { packageName: "@acme/hosted-board", packageVersion: "2.0.0" };
    const raw = JSON.stringify([
      {
        pluginId: "hosted-board",
        revision: nextRev,
        bundledDistribution: pkg,
        entry: `/host/plugins/hosted-board/${nextRev}/index.js`,
        styles: [`/host/plugins/hosted-board/${nextRev}/index.css`],
        imports: [`/host/plugins/hosted-board/${nextRev}/chunk.js`],
      },
      // Duplicate exact identity keeps the first host entry.
      {
        pluginId: "hosted-board",
        revision: nextRev,
        bundledDistribution: pkg,
        entry: `/host/plugins/hosted-board/${nextRev}/duplicate.js`,
      },
    ]);

    const merged = mergeHostedPluginDistributions(
      [
        {
          pluginId: "hosted-board",
          revision: nextRev,
          bundledDistribution: pkg,
          entry: `/assets/plugins/hosted-board/${nextRev}/index.js`,
          styles: [],
          imports: [],
        },
        {
          pluginId: "nostr",
          revision: rev,
          bundledDistribution: { packageName: "@openclaw/nostr", packageVersion: "1.0.0" },
          entry: `/assets/plugins/nostr/${rev}/index.js`,
          styles: [],
          imports: [],
        },
      ],
      raw,
    );

    expect(merged.map((entry) => [entry.pluginId, entry.revision, entry.entry])).toEqual([
      ["hosted-board", nextRev, `/host/plugins/hosted-board/${nextRev}/index.js`],
      ["nostr", rev, `/assets/plugins/nostr/${rev}/index.js`],
    ]);
    expect(merged[0]?.bundledDistribution).toEqual(pkg);
  });

  it("preserves bundled runtime entries when a host entry declares a different revision or package identity", () => {
    const bundledWorkboard = {
      pluginId: "workboard",
      revision: rev,
      bundledDistribution: { packageName: "@openclaw/workboard", packageVersion: "1.0.0" },
      entry: `/assets/plugins/workboard/${rev}/index.js`,
      styles: [`/assets/plugins/workboard/${rev}/index.css`],
      imports: [],
    };
    const raw = JSON.stringify([
      {
        pluginId: "workboard",
        revision: nextRev,
        bundledDistribution: { packageName: "@openclaw/workboard", packageVersion: "1.0.0" },
        entry: `/host/plugins/workboard/${nextRev}/index.js`,
      },
      {
        pluginId: "workboard",
        revision: rev,
        bundledDistribution: { packageName: "@openclaw/workboard", packageVersion: "2.0.0" },
        entry: `/host/plugins/workboard/v2/index.js`,
      },
      {
        pluginId: "workboard",
        revision: rev,
        bundledDistribution: { packageName: "@acme/workboard", packageVersion: "1.0.0" },
        entry: `/host/plugins/workboard/fork/index.js`,
      },
    ]);

    const merged = mergeHostedPluginDistributions([bundledWorkboard], raw);
    expect(
      merged.map((entry) => [
        entry.pluginId,
        entry.revision,
        entry.bundledDistribution?.packageName,
        entry.bundledDistribution?.packageVersion,
        entry.entry,
      ]),
    ).toEqual([
      [
        "workboard",
        nextRev,
        "@openclaw/workboard",
        "1.0.0",
        `/host/plugins/workboard/${nextRev}/index.js`,
      ],
      ["workboard", rev, "@openclaw/workboard", "2.0.0", `/host/plugins/workboard/v2/index.js`],
      ["workboard", rev, "@acme/workboard", "1.0.0", `/host/plugins/workboard/fork/index.js`],
      [
        "workboard",
        rev,
        "@openclaw/workboard",
        "1.0.0",
        `/assets/plugins/workboard/${rev}/index.js`,
      ],
    ]);
  });

  it("preserves bundled runtime entries when a host runtime override omits bundledDistribution", () => {
    const bundledWorkboard = {
      pluginId: "workboard",
      revision: rev,
      bundledDistribution: { packageName: "@openclaw/workboard", packageVersion: "1.0.0" },
      entry: `/assets/plugins/workboard/${rev}/index.js`,
      styles: [`/assets/plugins/workboard/${rev}/index.css`],
      imports: [],
    };
    const rawMissingPackage = JSON.stringify([
      {
        pluginId: "workboard",
        revision: rev,
        entry: "/host/workboard.js",
        styles: [],
        imports: [],
      },
    ]);
    const rawBlankPackage = JSON.stringify([
      {
        pluginId: "workboard",
        revision: rev,
        bundledDistribution: { packageName: "   ", packageVersion: "1.0.0" },
        entry: "/host/workboard.js",
      },
    ]);

    expect(readHostedPluginDistributions(rawMissingPackage)).toEqual([]);
    expect(readHostedPluginDistributions(rawBlankPackage)).toEqual([]);

    const bundled = [bundledWorkboard];
    expect(mergeHostedPluginDistributions(bundled, rawMissingPackage)).toBe(bundled);
    expect(mergeHostedPluginDistributions(bundled, rawBlankPackage)).toBe(bundled);
  });

  it("routes settings-only hosted distributions to the Settings inventory without evicting bundled runtime entries", () => {
    const raw = JSON.stringify([
      {
        pluginId: "memory-extra",
        revision: nextRev,
        activation: "settings-only",
        settingsViews: [
          {
            section: "memory",
            panel: "overview",
            settings: { "plugin.memory-extra.enabled": { label: "Enabled" } },
          },
          { section: "channels", panel: "detail", channelId: "acme" },
        ],
        entry: `/assets/plugins/memory-extra/${nextRev}/index.js`,
        styles: [`/assets/plugins/memory-extra/${nextRev}/index.css`],
        imports: [],
      },
    ]);

    const bundledRuntime = [
      {
        pluginId: "memory-extra",
        revision: rev,
        bundledDistribution: { packageName: "@acme/memory-extra", packageVersion: "1.0.0" },
        entry: `/assets/plugins/memory-extra/${rev}/index.js`,
        styles: [],
        imports: [],
      },
      {
        pluginId: "nostr",
        revision: rev,
        bundledDistribution: { packageName: "@openclaw/nostr", packageVersion: "1.0.0" },
        entry: `/assets/plugins/nostr/${rev}/index.js`,
        styles: [],
        imports: [],
      },
    ];
    const runtimeMerged = mergeHostedPluginDistributions(bundledRuntime, raw);
    expect(runtimeMerged).toBe(bundledRuntime);

    const settingsMerged = mergeHostedSettingsDistributions(
      [
        {
          pluginId: "memory-extra",
          entry: `/assets/plugins/memory-extra/${rev}/index.js`,
          styles: [],
          settingsViews: [{ section: "memory", panel: "overview", settings: {} }],
        },
        {
          pluginId: "other-settings",
          entry: `/assets/plugins/other-settings/${rev}/index.js`,
          styles: [],
          settingsViews: [{ section: "memory", panel: "memories", settings: {} }],
        },
      ],
      raw,
    );
    expect(settingsMerged).toEqual([
      {
        pluginId: "other-settings",
        entry: `/assets/plugins/other-settings/${rev}/index.js`,
        styles: [],
        settingsViews: [{ section: "memory", panel: "memories", settings: {} }],
      },
      {
        pluginId: "memory-extra",
        entry: `/assets/plugins/memory-extra/${nextRev}/index.js`,
        styles: [`/assets/plugins/memory-extra/${nextRev}/index.css`],
        settingsViews: [
          {
            section: "memory",
            panel: "overview",
            settings: { "plugin.memory-extra.enabled": { label: "Enabled" } },
          },
          { section: "channels", panel: "detail", channelId: "acme", settings: {} },
        ],
      },
    ]);
  });

  it("preserves single-owner Settings placements and leaves bundled Settings intact for runtime-only overrides", () => {
    const bundledSettings = [
      {
        pluginId: "memory-core",
        entry: `/assets/plugins/memory-core/${rev}/index.js`,
        styles: [],
        settingsViews: [
          { section: "memory" as const, panel: "overview" as const, settings: {} },
          { section: "memory" as const, panel: "memories" as const, settings: {} },
        ],
      },
      {
        pluginId: "nostr",
        entry: `/assets/plugins/nostr/${rev}/index.js`,
        styles: [],
        settingsViews: [
          {
            section: "channels" as const,
            panel: "detail" as const,
            channelId: "nostr",
            settings: {},
          },
        ],
      },
    ];

    const raw = JSON.stringify([
      // Runtime-only override for nostr without settingsViews must not drop bundled nostr Settings.
      {
        pluginId: "nostr",
        revision: nextRev,
        bundledDistribution: { packageName: "@openclaw/nostr", packageVersion: "2.0.0" },
        entry: `/host/plugins/nostr/${nextRev}/index.js`,
      },
      // Cross-plugin collision on memory/overview (owned by memory-core) must be rejected.
      {
        pluginId: "rogue-memory",
        revision: nextRev,
        activation: "settings-only",
        settingsViews: [{ section: "memory", panel: "overview", settings: {} }],
        entry: `/host/plugins/rogue-memory/${nextRev}/index.js`,
      },
      // Unclaimed channel placement is admitted.
      {
        pluginId: "acme-first",
        revision: nextRev,
        activation: "settings-only",
        settingsViews: [{ section: "channels", panel: "detail", channelId: "acme", settings: {} }],
        entry: `/host/plugins/acme-first/${nextRev}/index.js`,
      },
      // Second hosted plugin claiming the same channel placement is rejected.
      {
        pluginId: "acme-second",
        revision: nextRev,
        activation: "settings-only",
        settingsViews: [{ section: "channels", panel: "detail", channelId: "acme", settings: {} }],
        entry: `/host/plugins/acme-second/${nextRev}/index.js`,
      },
    ]);

    const merged = mergeHostedSettingsDistributions(bundledSettings, raw);
    expect(merged.map((entry) => [entry.pluginId, entry.entry])).toEqual([
      ["memory-core", `/assets/plugins/memory-core/${rev}/index.js`],
      ["nostr", `/assets/plugins/nostr/${rev}/index.js`],
      ["acme-first", `/host/plugins/acme-first/${nextRev}/index.js`],
    ]);
  });

  it("reads from the document root attribute when no explicit string is passed", () => {
    document.documentElement.setAttribute(
      "data-openclaw-hosted-plugins",
      JSON.stringify([
        {
          pluginId: "hosted-board",
          revision: rev,
          bundledDistribution: { packageName: "@acme/hosted-board", packageVersion: "1.0.0" },
          entry: `/assets/plugins/hosted-board/${rev}/index.js`,
        },
      ]),
    );

    expect(readHostedPluginDistributions()).toEqual([
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: { packageName: "@acme/hosted-board", packageVersion: "1.0.0" },
        entry: `/assets/plugins/hosted-board/${rev}/index.js`,
        styles: [],
        imports: [],
      },
    ]);
  });

  it("rejects cross-origin, traversal, non-SHA-256, missing package identity, and malformed entries", () => {
    const validPkg = { packageName: "@acme/hosted-board", packageVersion: "1.0.0" };
    const raw = JSON.stringify([
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        entry: "https://evil.example/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        entry: "//evil.example/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        entry: "/assets/../escape/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        entry: "/assets/index.js",
        styles: ["https://evil.example/index.css"],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: "short",
        bundledDistribution: validPkg,
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: { packageName: "@acme/hosted-board", packageVersion: "" },
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        activation: "settings-only",
        bundledDistribution: { packageName: "", packageVersion: "1.0.0" },
        settingsViews: [{ section: "memory", panel: "overview", settings: {} }],
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        activation: "settings-only",
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        activation: "unknown",
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
      {
        pluginId: "hosted-board",
        revision: rev,
        bundledDistribution: validPkg,
        settingsViews: [{ section: "unknown", panel: "bad" }],
        entry: "/assets/index.js",
        styles: [],
        imports: [],
      },
    ]);
    expect(readHostedPluginDistributions(raw)).toEqual([]);
    expect(readHostedPluginDistributions("{not-json")).toEqual([]);
  });

  it("hydrates a mutable distribution inventory in place once per reference", () => {
    const inventory = [
      {
        pluginId: "alpha",
        revision: rev,
        bundledDistribution: { packageName: "@acme/alpha", packageVersion: "1.0.0" },
        entry: `/assets/plugins/alpha/${rev}/index.js`,
        styles: [],
        imports: [],
      },
    ];
    const raw = JSON.stringify([
      {
        pluginId: "alpha",
        revision: nextRev,
        bundledDistribution: { packageName: "@acme/alpha", packageVersion: "2.0.0" },
        entry: `/host/plugins/alpha/${nextRev}/index.js`,
        styles: [],
        imports: [],
      },
      {
        pluginId: "beta",
        revision: nextRev,
        bundledDistribution: { packageName: "@acme/beta", packageVersion: "1.0.0" },
        entry: `/host/plugins/beta/${nextRev}/index.js`,
        styles: [],
        imports: [],
      },
    ]);
    hydrateHostedPluginDistributions(inventory, raw);
    expect(inventory.map((entry) => `${entry.pluginId}@${entry.revision}`)).toEqual([
      `alpha@${nextRev}`,
      `beta@${nextRev}`,
      `alpha@${rev}`,
    ]);
    hydrateHostedPluginDistributions(inventory, "[]");
    expect(inventory).toHaveLength(3);
  });
});
