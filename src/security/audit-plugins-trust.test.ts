import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { HookInstallRecord } from "../config/types.hooks.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import type { InstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { createPathResolutionEnv, withEnvAsync } from "../test-utils/env.js";
import { collectPluginsTrustFindings } from "./audit-plugins-trust.js";
import { collectPluginsCodeSafetyFindings } from "./audit.deep.runtime.js";
import { runSecurityAuditCore } from "./audit.js";

const mockChannelPlugins = vi.hoisted(() => [
  {
    id: "discord",
    capabilities: {},
    commands: {},
    config: { listAccountIds: () => [], resolveAccount: () => null },
  },
]);
const mockPluginRegistryIds = vi.hoisted(() => ["anthropic", "discord", "some-plugin"]);
const mockDiagnostics = vi.hoisted(() => [] as { code: string; errorCode: string }[]);
const mockPackage = vi.hoisted(() => ({ rootDir: "", linkedRoot: "" }));
const mockManifests = vi.hoisted(() => [] as { id: string; kind: string | string[] }[]);

// mock-isolation: Provide manifest kinds for the fixture registry without live discovery.
vi.mock("../plugins/manifest-registry-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/manifest-registry-installed.js")>()),
  loadPluginManifestRegistryForInstalledIndex: () => ({ plugins: mockManifests, diagnostics: [] }),
}));

const mockPluginTools = vi.hoisted(() => ({ names: ["some_plugin_tool"] as string[] | undefined }));

const readInstalledPackageVersionMock = vi.hoisted(() =>
  vi.fn(async (dir: string): Promise<string | undefined> => {
    if (dir.includes("/extensions/voice-call") || dir.includes("\\extensions\\voice-call")) {
      return "9.9.9";
    }
    if (dir.includes("/hooks/test-hooks") || dir.includes("\\hooks\\test-hooks")) {
      return "8.8.8";
    }
    return undefined;
  }),
);

vi.mock("../infra/package-update-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/package-update-utils.js")>()),
  readInstalledPackageVersion: readInstalledPackageVersionMock,
}));

vi.mock("../plugins/plugin-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-registry.js")>()),
  createPluginRegistryIdNormalizer: () => (id: string) =>
    id === "previous-demo" ? "some-plugin" : id,
  loadPluginRegistrySnapshot: () => ({
    diagnostics: mockDiagnostics,
    plugins: [
      ...mockPluginRegistryIds,
      ...(mockPackage.rootDir ? ["pack/one", "pack/two"] : []),
    ].map((pluginId) => ({
      origin: "config",
      rootDir:
        pluginId === "some-plugin" && mockPackage.linkedRoot
          ? mockPackage.linkedRoot
          : pluginId.startsWith("pack/")
            ? mockPackage.rootDir
            : path.resolve("fixtures", pluginId),
      installOwner: pluginId.startsWith("pack/")
        ? "pack"
        : pluginId === "some-plugin"
          ? pluginId
          : undefined,
      pluginId,
      contributions:
        pluginId === "some-plugin" && mockPluginTools.names !== undefined
          ? { contracts: { tools: mockPluginTools.names } }
          : undefined,
    })),
  }),
}));

// mock-isolation: Trust findings use fixture channels without loading installed channel runtimes.
vi.mock("../channels/plugins/read-only.js", () => ({
  listReadOnlyChannelPluginsForConfigAsync: async () => mockChannelPlugins,
}));

vi.mock("../channels/read-only-account-inspect.js", () => ({
  inspectReadOnlyChannelAccount: () => null,
}));

describe("security audit install metadata findings", () => {
  let fixtureRoot = "";
  let caseId = 0;

  const makeTmpDir = async (label: string) => {
    const dir = path.join(fixtureRoot, `case-${caseId++}-${label}`);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  };

  const runInstallMetadataAudit = (cfg: OpenClawConfig, stateDir: string) =>
    collectPluginsTrustFindings({ cfg, stateDir });

  const writeHookInstalls = (
    stateDir: string,
    installs: Record<string, HookInstallRecord>,
  ): void => {
    writeConfigMachineState("hooks.internal.installs", installs, {
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    });
  };

  const requireInstallFinding = (
    findings: Awaited<ReturnType<typeof runInstallMetadataAudit>>,
    checkId: string,
  ) => {
    const finding = findings.find((entry) => entry.checkId === checkId);
    if (!finding) {
      throw new Error(`Expected ${checkId} finding`);
    }
    return finding;
  };

  const writePluginIndexInstallRecords = async (
    stateDir: string,
    records: Record<string, PluginInstallRecord>,
  ) => {
    const index: InstalledPluginIndex = {
      version: 1,
      hostContractVersion: "2026.4.25",
      compatRegistryVersion: "compat",
      migrationVersion: 1,
      policyHash: "policy",
      generatedAtMs: Date.now(),
      installRecords: records,
      plugins: [],
      diagnostics: [],
    };
    await writePersistedInstalledPluginIndex(index, { stateDir });
  };

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-security-install-"));
  });

  afterEach(async () => {
    mockPackage.rootDir = "";
    mockPackage.linkedRoot = "";
    mockManifests.length = 0;
    mockDiagnostics.length = 0;
    await closeOpenClawStateDatabaseAsync();
  });

  afterAll(async () => {
    await closeOpenClawStateDatabaseAsync();
    if (fixtureRoot) {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.each(["copied", "npm", "linked"])(
    "audits %s plugin roots once by plugin id",
    async (layout) => {
      const stateDir = await makeTmpDir(layout);
      const root =
        layout === "copied"
          ? path.join(stateDir, "extensions", "some-plugin")
          : layout === "npm"
            ? path.join(stateDir, "npm", "projects", "demo", "node_modules", "demo")
            : await makeTmpDir("external-source");
      await fs.mkdir(root, { recursive: true });
      mockPackage.linkedRoot = await fs.realpath(root);
      await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
      await writePluginIndexInstallRecords(stateDir, {
        "some-plugin":
          layout === "npm"
            ? { source: "npm", installPath: root }
            : { source: "path", sourcePath: root },
      });
      const trust = await runInstallMetadataAudit({}, stateDir);
      expect(
        requireInstallFinding(
          trust,
          layout === "copied" ? "plugins.extensions_no_allowlist" : "plugins.recorded_no_allowlist",
        ).detail,
      ).toContain("Found 1 extension(s)");
      expect(
        requireInstallFinding(
          trust,
          layout === "copied"
            ? "plugins.tools_reachable_permissive_policy"
            : "plugins.recorded_tools_reachable_permissive_policy",
        ).detail,
      ).toContain("Enabled extension plugins: some-plugin.");
      const deep = await collectPluginsCodeSafetyFindings({ stateDir });
      expect(
        deep.filter(
          (item) =>
            item.checkId ===
            (layout === "copied" ? "plugins.code_safety" : "plugins.code_safety.recorded"),
        ),
      ).toEqual([
        expect.objectContaining({
          title: expect.stringContaining("some-plugin"),
          remediation: expect.stringContaining("openclaw plugins uninstall some-plugin"),
        }),
      ]);
    },
  );

  it("keeps copied and linked tool warnings independently suppressible", async () => {
    const stateDir = await makeTmpDir("mixed");
    const root = await makeTmpDir("linked");
    mockPackage.linkedRoot = await fs.realpath(root);
    await fs.mkdir(path.join(stateDir, "extensions", "example-plugin"), { recursive: true });
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: root },
    });
    const warnings = async (cfg: OpenClawConfig) =>
      (await runInstallMetadataAudit(cfg, stateDir))
        .filter(
          (item) =>
            item.checkId === "plugins.tools_reachable_permissive_policy" ||
            item.checkId === "plugins.recorded_tools_reachable_permissive_policy",
        )
        .map((item) => item.detail.split("\n")[0]);
    const plugins = { allow: ["example-plugin", "some-plugin"] };
    expect(await warnings({ plugins })).toEqual([
      "Enabled extension plugins: example-plugin.",
      "Enabled extension plugins: some-plugin.",
    ]);
    expect(await warnings({ plugins, tools: { allow: ["some_plugin_tool"] } })).toEqual([
      "Enabled extension plugins: some-plugin.",
    ]);
  });

  it("applies saved copied tool selectors in directory order without hiding linked tools", async () => {
    const stateDir = await makeTmpDir("saved-selector");
    const extensions = path.join(stateDir, "extensions");
    const encoded = "@scope-demo-6b73fbdcaf";
    const copied = path.join(extensions, encoded);
    await fs.mkdir(copied, { recursive: true });
    await fs.mkdir(path.join(extensions, "0-first"));
    mockPackage.rootDir = await fs.realpath(copied);
    mockPackage.linkedRoot = await fs.realpath(await makeTmpDir("outside"));
    await writePluginIndexInstallRecords(stateDir, {
      pack: { source: "path", installPath: copied },
      "some-plugin": { source: "path", sourcePath: mockPackage.linkedRoot },
    });
    const checkId = "plugins.tools_reachable_permissive_policy";
    const detailIncludes = `Enabled extension plugins: 0-first, ${encoded}.`;
    const report = await runSecurityAuditCore({
      stateDir,
      env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      config: {
        security: {
          audit: { suppressions: [{ checkId, detailIncludes, reason: "accepted copied tools" }] },
        },
      },
      sourceConfig: {},
      plugins: [],
    });
    expect(report.suppressedFindings).toContainEqual(
      expect.objectContaining({
        checkId,
        detail: expect.stringContaining(detailIncludes),
      }),
    );
    expect(
      report.findings.filter(
        (entry) => entry.checkId === "plugins.recorded_tools_reachable_permissive_policy",
      ),
    ).toEqual([
      expect.objectContaining({
        detail: expect.stringContaining("Enabled extension plugins: some-plugin."),
      }),
    ]);
  });

  it.each([
    ["some-plugin", "Enabled extension plugins: some-plugin, zcopy."],
    ["previous-demo", "Enabled extension plugins: previous-demo, zcopy."],
    ["some-plugin", "agents.entries.linkonly"],
  ])("preserves the copied aggregate for %s matching %s", async (encoded, detailIncludes) => {
    const stateDir = await makeTmpDir("saved-selector");
    const extensions = path.join(stateDir, "extensions");

    const copied = path.join(extensions, encoded);
    await fs.mkdir(copied, { recursive: true });
    await fs.mkdir(path.join(extensions, "zcopy"));

    mockPackage.linkedRoot = await fs.realpath(await makeTmpDir("outside"));
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: mockPackage.linkedRoot },
    });
    const checkId = "plugins.tools_reachable_permissive_policy";

    const report = await runSecurityAuditCore({
      stateDir,
      env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      config: {
        agents: { entries: { linkonly: { tools: { allow: ["some_plugin_tool"] } } } },
        security: {
          audit: { suppressions: [{ checkId, detailIncludes, reason: "accepted copied tools" }] },
        },
      },
      sourceConfig: {},
      plugins: [],
    });
    expect(report.suppressedFindings).toContainEqual(
      expect.objectContaining({
        checkId,
        detail: expect.stringContaining(detailIncludes),
      }),
    );
    expect(
      report.findings.filter(
        (entry) => entry.checkId === "plugins.recorded_tools_reachable_permissive_policy",
      ),
    ).toEqual([
      expect.objectContaining({
        detail: expect.stringContaining("Enabled extension plugins: some-plugin."),
      }),
    ]);
  });

  it("separates same-name copied and linked scan findings", async () => {
    const stateDir = await makeTmpDir("collision");
    const copy = path.join(stateDir, "extensions", "demo");
    const linked = await makeTmpDir("linked");
    await fs.mkdir(copy, { recursive: true });
    for (const root of [copy, linked]) {
      await fs.writeFile(path.join(root, "index.js"), "function unused(){eval('1');}");
    }
    await writePluginIndexInstallRecords(stateDir, {
      demo: { source: "path", sourcePath: linked },
    });
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(deep.map((item) => item.checkId).toSorted()).toEqual([
      "plugins.code_safety",
      "plugins.code_safety.recorded",
    ]);
  });
  it("withholds phantom advice on registry inspection failure", async () => {
    const stateDir = await makeTmpDir("denied");
    const linked = await makeTmpDir("plugin");
    await writePluginIndexInstallRecords(stateDir, {
      demo: { source: "path", sourcePath: linked },
    });
    mockDiagnostics.push({ code: "plugin-discovery-inspection-failed", errorCode: "EACCES" });
    const findings = await runInstallMetadataAudit({ plugins: { allow: ["demo"] } }, stateDir);
    expect(findings.map((item) => item.checkId)).not.toContain("plugins.allow_phantom_entries");
    expect(requireInstallFinding(findings, "plugins.allow_inventory_incomplete").detail).toContain(
      "EACCES",
    );
  });
  it("keeps selected linked tools active under a saved selector for the same copied ID", async () => {
    const stateDir = await makeTmpDir("collision");
    await fs.mkdir(path.join(stateDir, "extensions", "some-plugin"), { recursive: true });
    mockPackage.linkedRoot = await fs.realpath(await makeTmpDir("winner"));
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: mockPackage.linkedRoot },
    });
    const report = await runSecurityAuditCore({
      stateDir,
      env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      config: {
        plugins: { allow: ["some-plugin"] },
        security: {
          audit: {
            suppressions: [
              {
                checkId: "plugins.tools_reachable_permissive_policy",
                detailIncludes: "Enabled extension plugins: some-plugin.",
                reason: "accepted copied tools",
              },
            ],
          },
        },
      },
      sourceConfig: {},
      plugins: [],
    });
    expect(
      requireInstallFinding(report.findings, "plugins.recorded_tools_reachable_permissive_policy")
        .detail,
    ).toContain("some-plugin");
    expect(report.suppressedFindings ?? []).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "avoids phantom claims when the copied inventory is unreadable",
    async () => {
      const stateDir = await makeTmpDir("denied");
      const extensions = path.join(stateDir, "extensions");
      await fs.mkdir(path.join(extensions, "hidden-copy"), { recursive: true });
      mockPackage.linkedRoot = await fs.realpath(await makeTmpDir("readable"));
      await writePluginIndexInstallRecords(stateDir, {
        "some-plugin": { source: "path", sourcePath: mockPackage.linkedRoot },
      });
      await fs.chmod(extensions, 0);
      try {
        const trust = await runInstallMetadataAudit(
          { plugins: { allow: ["hidden-copy", "some-plugin"] } },
          stateDir,
        );
        expect(trust.map((item) => item.checkId)).not.toContain("plugins.allow_phantom_entries");
        expect(
          requireInstallFinding(trust, "plugins.recorded_tools_reachable_permissive_policy").detail,
        ).toContain("some-plugin");
      } finally {
        await fs.chmod(extensions, 0o700);
      }
    },
  );

  it("keeps a copied legacy basename from borrowing the selected linked tools", async () => {
    const stateDir = await makeTmpDir("linked-alias");
    await fs.mkdir(path.join(stateDir, "extensions", "previous-demo"), { recursive: true });
    mockPackage.linkedRoot = await fs.realpath(await makeTmpDir("linked-winner"));
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: mockPackage.linkedRoot },
    });
    const trust = await runInstallMetadataAudit({}, stateDir);
    expect(
      trust.filter((item) => item.checkId.endsWith("tools_reachable_permissive_policy")),
    ).toEqual([
      expect.objectContaining({
        checkId: "plugins.recorded_tools_reachable_permissive_policy",
        detail: expect.stringContaining("Enabled extension plugins: some-plugin."),
      }),
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "explains incomplete allowlist checks in the plain audit and resumes them after recovery",
    async () => {
      const stateDir = await makeTmpDir("partial");
      await fs.mkdir(path.join(stateDir, "extensions", "copy"), { recursive: true });
      const parent = await makeTmpDir("private");
      const root = path.join(parent, "blocked");
      await fs.mkdir(root);
      await writePluginIndexInstallRecords(stateDir, {
        blocked: { source: "path", installPath: root },
      });
      const audit = () =>
        runSecurityAuditCore({
          stateDir,
          env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
          config: { plugins: { allow: ["copy", "stale-id"] } },
          sourceConfig: {},
          plugins: [],
        });
      await fs.chmod(parent, 0);
      try {
        const deep = await collectPluginsCodeSafetyFindings({ stateDir });
        expect(deep.map((item) => item.checkId)).toContain(
          "plugins.code_safety.recorded.scan_failed",
        );
        expect(deep.map((item) => item.checkId)).not.toContain("plugins.code_safety.scan_failed");
        const { findings } = await audit();
        expect(findings.map((item) => item.checkId)).not.toContain("plugins.allow_phantom_entries");
        expect(requireInstallFinding(findings, "plugins.allow_inventory_incomplete")).toMatchObject(
          {
            severity: "warn",
            detail: expect.stringContaining("EACCES"),
            remediation: expect.stringContaining("openclaw security audit"),
          },
        );
      } finally {
        await fs.chmod(parent, 0o700);
      }
      const { findings } = await audit();
      expect(findings.map((item) => item.checkId)).not.toContain(
        "plugins.allow_inventory_incomplete",
      );
      expect(requireInstallFinding(findings, "plugins.allow_phantom_entries").detail).toContain(
        "stale-id",
      );
    },
  );

  it("reports the configured copied scan path through a symlinked extensions root", async () => {
    const stateDir = await makeTmpDir("symlinked");
    const extensions = path.join(stateDir, "extensions");
    await fs.symlink(await makeTmpDir("physical"), extensions, "junction");
    const copied = path.join(extensions, "copy");
    await fs.mkdir(copied);
    await writePluginIndexInstallRecords(stateDir, {
      copy: { source: "path", installPath: copied },
    });
    for (let i = 0; i < 501; i++) {
      await fs.writeFile(path.join(copied, i + ".js"), "void 0;");
    }
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(deep.filter((item) => item.checkId === "plugins.code_safety.scan_truncated")).toEqual([
      expect.objectContaining({ detail: expect.stringContaining(copied) }),
    ]);
  });

  it("retains the copied directory title for a scoped install", async () => {
    const stateDir = await makeTmpDir("encoded");
    const name = "@scope-demo-6b73fbdcaf";
    const root = path.join(stateDir, "extensions", name);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
    await writePluginIndexInstallRecords(stateDir, {
      "@scope/demo": { source: "path", installPath: root },
    });
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(requireInstallFinding(deep, "plugins.code_safety").title).toContain(name);
  });

  it("keeps recorded no-allowlist findings active under copied suppressions", async () => {
    const stateDir = await makeTmpDir("no-allowlist");
    await fs.mkdir(path.join(stateDir, "extensions", "copy"), { recursive: true });
    const linked = await makeTmpDir("external");
    await writePluginIndexInstallRecords(stateDir, {
      demo: { source: "path", sourcePath: linked },
    });
    const checkId = "plugins.extensions_no_allowlist";
    const report = await runSecurityAuditCore({
      stateDir,
      env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      config: { security: { audit: { suppressions: [{ checkId, reason: "accepted copy" }] } } },
      sourceConfig: {},
      plugins: [],
    });
    expect(report.suppressedFindings?.filter((item) => item.checkId === checkId)).toHaveLength(1);
    expect(
      requireInstallFinding(report.findings, "plugins.recorded_no_allowlist").detail,
    ).toContain("Found 1 extension(s)");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "coalesces a denied recorded copy with its extensions listing failure",
    async () => {
      const stateDir = await makeTmpDir("denied-copy");
      const extensions = path.join(stateDir, "extensions");
      const copy = path.join(extensions, "copied");
      await fs.mkdir(copy, { recursive: true });
      await writePluginIndexInstallRecords(stateDir, {
        copied: { source: "path", installPath: copy },
      });
      await fs.chmod(extensions, 0);
      try {
        const deep = await collectPluginsCodeSafetyFindings({ stateDir });
        expect(deep.map((item) => item.checkId)).toEqual(["plugins.code_safety.scan_failed"]);
      } finally {
        await fs.chmod(extensions, 0o700);
      }
    },
  );

  it("separates copied warnings from external roots in the selected home", async () => {
    const stateDir = await makeTmpDir("selected-state");
    const home = await makeTmpDir("selected-home");
    const env = {
      HOME: home,
      OPENCLAW_HOME: home,
      USERPROFILE: home,
      OPENCLAW_STATE_DIR: stateDir,
    };
    const extensions = path.join(stateDir, "extensions");
    const linked = path.join(home, "plugins", "selected-demo");
    await fs.mkdir(path.join(extensions, "copied"), { recursive: true });
    await fs.mkdir(linked, { recursive: true });
    await fs.writeFile(path.join(linked, "index.js"), "function unused() { eval('1'); }");
    await writePluginIndexInstallRecords(stateDir, {
      "selected-demo": { source: "path", sourcePath: "~/plugins/selected-demo" },
    });
    const params = { cfg: {}, stateDir, env, workspaceDir: path.join(home, "workspace") };
    const warnings = (await collectPluginsTrustFindings(params)).filter(
      (item) =>
        item.checkId === "plugins.extensions_no_allowlist" ||
        item.checkId === "plugins.recorded_no_allowlist",
    );
    expect(warnings).toHaveLength(2);
    expect(warnings.filter((item) => item.detail.includes(`under ${extensions}`))).toHaveLength(1);
    const deep = await collectPluginsCodeSafetyFindings(params);
    expect(requireInstallFinding(deep, "plugins.code_safety.recorded").title).toContain(
      "selected-demo",
    );
  });

  it("checks allowed runtime entries but scans the package once by install owner", async () => {
    const stateDir = await makeTmpDir("package");
    const root = await makeTmpDir("external-pack");
    mockPackage.rootDir = await fs.realpath(root);
    await writePluginIndexInstallRecords(stateDir, { pack: { source: "path", sourcePath: root } });
    await fs.writeFile(path.join(root, "package.json"), "{");
    await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
    const trust = await runInstallMetadataAudit({ plugins: { allow: ["pack/one"] } }, stateDir);
    expect(
      requireInstallFinding(trust, "plugins.recorded_tools_reachable_permissive_policy").detail,
    ).toContain("Enabled extension plugins: pack/one.");
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    for (const id of [
      "plugins.code_safety.recorded.manifest_parse_error",
      "plugins.code_safety.recorded",
    ]) {
      expect(deep.filter((item) => item.checkId === id)).toEqual([
        expect.objectContaining({
          remediation: expect.stringContaining("openclaw plugins uninstall pack"),
        }),
      ]);
    }
  });

  it("reports linked memory tools activated by an explicit slot outside the allowlist", async () => {
    const stateDir = await makeTmpDir("slot");
    const root = await makeTmpDir("linked-memory");
    mockPackage.linkedRoot = await fs.realpath(root);
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: root },
    });
    const cfg = {
      plugins: { allow: ["discord"], slots: { memory: "some-plugin" } },
      tools: { allow: ["some_plugin_tool"] },
    };
    const checkId = "plugins.recorded_tools_reachable_permissive_policy";
    const findings = await runInstallMetadataAudit(cfg, stateDir);
    expect(requireInstallFinding(findings, checkId).detail).toContain(
      "Enabled extension plugins: some-plugin.",
    );
    const denied = await runInstallMetadataAudit(
      {
        ...cfg,
        plugins: { ...cfg.plugins, deny: ["some-plugin"] },
      },
      stateDir,
    );
    expect(denied.some((finding) => finding.checkId === checkId)).toBe(false);
  });

  it("keeps disabled memory plugins in static scans but excludes their tools", async () => {
    const stateDir = await makeTmpDir("memory-off");
    const root = await makeTmpDir("linked-memory-off");
    mockPackage.linkedRoot = await fs.realpath(root);
    mockManifests.push({ id: "some-plugin", kind: "memory" });
    await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: root },
    });
    const cfg = {
      plugins: { allow: ["some-plugin"], slots: { memory: "none" } },
      tools: { allow: ["some_plugin_tool"] },
    };
    const checkId = "plugins.recorded_tools_reachable_permissive_policy";
    const trust = await runInstallMetadataAudit(cfg, stateDir);
    expect(trust.map((item) => item.checkId)).not.toContain(checkId);
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(requireInstallFinding(deep, "plugins.code_safety.recorded").title).toContain(
      "some-plugin",
    );
    mockManifests[0].kind = ["memory", "context-engine"];
    expect(
      requireInstallFinding(await runInstallMetadataAudit(cfg, stateDir), checkId).detail,
    ).toContain("some-plugin");
  });

  it("reports both undiscovered allowlist IDs regardless of shared root record order", async () => {
    const root = await makeTmpDir("shared-invalid");
    await fs.writeFile(path.join(root, "openclaw.plugin.json"), "{");
    const allow = ["first", "second"];
    for (const ids of [allow, allow.toReversed()]) {
      const stateDir = await makeTmpDir("shared-order");
      await writePluginIndexInstallRecords(
        stateDir,
        Object.fromEntries(ids.map((id) => [id, { source: "path", sourcePath: root }])),
      );
      const findings = await runInstallMetadataAudit({ plugins: { allow } }, stateDir);
      expect(requireInstallFinding(findings, "plugins.allow_phantom_entries").detail).toContain(
        "first, second",
      );
    }
  });

  it("checks reachability through a legacy allowlist ID", async () => {
    const stateDir = await makeTmpDir("legacy-id");
    const root = await makeTmpDir("linked-demo");
    mockPackage.linkedRoot = await fs.realpath(root);
    await writePluginIndexInstallRecords(stateDir, {
      "some-plugin": { source: "path", sourcePath: root },
    });
    const findings = await runInstallMetadataAudit(
      { plugins: { allow: ["previous-demo"] } },
      stateDir,
    );
    expect(
      requireInstallFinding(findings, "plugins.recorded_tools_reachable_permissive_policy").detail,
    ).toContain("Enabled extension plugins: some-plugin.");
  });

  it("counts and scans an undiscovered recorded root without reporting reachable tools", async () => {
    const stateDir = await makeTmpDir("undiscovered");
    const root = await makeTmpDir("invalid-link");
    await fs.writeFile(path.join(root, "openclaw.plugin.json"), "{");
    await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
    await writePluginIndexInstallRecords(stateDir, {
      "broken-link": { source: "path", sourcePath: root },
    });
    const trust = await runInstallMetadataAudit({}, stateDir);
    expect(requireInstallFinding(trust, "plugins.recorded_no_allowlist").detail).toContain(
      "Found 1 extension(s)",
    );
    expect(trust.map((item) => item.checkId)).not.toContain(
      "plugins.recorded_tools_reachable_permissive_policy",
    );
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(requireInstallFinding(deep, "plugins.code_safety.recorded").title).toContain(
      "broken-link",
    );
  });

  it("withholds uninstall advice for a shadowed owner", async () => {
    const stateDir = await makeTmpDir("shadow");
    const root = await makeTmpDir("shadow-package");
    await fs.writeFile(path.join(root, "package.json"), "{");
    await writePluginIndexInstallRecords(stateDir, {
      discord: { source: "npm", installPath: root },
    });
    const findings = await collectPluginsCodeSafetyFindings({ stateDir });
    const advice = requireInstallFinding(
      findings,
      "plugins.code_safety.recorded.manifest_parse_error",
    ).remediation;
    expect(advice).toContain("plugins doctor");
    expect(advice).not.toContain("plugins uninstall");
  });

  it("scans a shared root once without selecting a conflicting uninstall owner", async () => {
    const stateDir = await makeTmpDir("shared");
    const root = await makeTmpDir("shared-package");
    await fs.writeFile(path.join(root, "index.js"), "function unused() { eval('1'); }");
    await writePluginIndexInstallRecords(stateDir, {
      first: { source: "npm", installPath: root },
      second: { source: "path", sourcePath: root },
    });
    const findings = await collectPluginsCodeSafetyFindings({ stateDir });
    const scans = findings.filter((item) => item.checkId === "plugins.code_safety.recorded");
    expect(scans).toHaveLength(1);
    expect(scans[0]?.remediation).toContain("conflicting install records");
    expect(scans[0]?.remediation).toContain("openclaw plugins registry --json");
    expect(scans[0]?.remediation).not.toContain("plugins uninstall");
  });

  it.each(["demo+tools", "demo tools", "-demo"])(
    "provides safe removal guidance for %s",
    async (id) => {
      const stateDir = await makeTmpDir("owner");
      const root = await makeTmpDir("owner-package");
      await fs.writeFile(path.join(root, "package.json"), "{");
      await writePluginIndexInstallRecords(stateDir, {
        [id]: { source: "path", sourcePath: root },
      });
      const findings = await collectPluginsCodeSafetyFindings({ stateDir });
      const advice = requireInstallFinding(
        findings,
        "plugins.code_safety.recorded.manifest_parse_error",
      ).remediation;
      expect(advice).not.toContain("<install-id>");
      if (id !== "demo+tools") {
        expect(advice).toContain("plugins uninstall --dry-run --");
      }
      expect(advice).toContain(
        id === "demo+tools" ? "plugins uninstall demo+tools --dry-run" : "plugins registry --json",
      );
    },
  );

  it("keeps directory guidance for an unindexed extension", async () => {
    const stateDir = await makeTmpDir("unindexed");
    const root = path.join(stateDir, "extensions", "legacy");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), "{");
    const deep = await collectPluginsCodeSafetyFindings({ stateDir });
    expect(
      requireInstallFinding(deep, "plugins.code_safety.manifest_parse_error").remediation,
    ).toContain("extensions state directory");
  });

  it("evaluates install metadata findings", async () => {
    type Flags = Partial<Record<"pinned" | "integrity" | "resolved" | "drift", boolean>>;
    const cases: Array<[string, Flags, string[], string[]]> = [
      ["unpinned", {}, ["unpinned_npm_specs", "missing_integrity"], []],
      [
        "pinned",
        { pinned: true, integrity: true },
        [],
        ["unpinned_npm_specs", "missing_integrity"],
      ],
      [
        "unpinned with resolved metadata",
        { integrity: true, resolved: true },
        ["unpinned_npm_specs"],
        ["missing_integrity"],
      ],
      ["version drift", { pinned: true, integrity: true, drift: true }, ["version_drift"], []],
    ];
    for (const [name, flags, present, absent] of cases) {
      const stateDir = await makeTmpDir(name);
      const record = (packageName: string, integrity: string): HookInstallRecord => ({
        source: "npm",
        spec: `@openclaw/${packageName}${flags.pinned ? "@1.2.3" : ""}`,
        ...(flags.integrity ? { integrity } : {}),
        ...(flags.resolved ? { resolvedSpec: `@openclaw/${packageName}@1.2.3` } : {}),
        ...(flags.drift ? { resolvedVersion: "1.2.3" } : {}),
      });
      await writePluginIndexInstallRecords(stateDir, {
        "voice-call": record("voice-call", "sha512-plugin"),
      });
      writeHookInstalls(stateDir, { "test-hooks": record("test-hooks", "sha512-hook") });
      const findings = await runInstallMetadataAudit({}, stateDir);
      for (const owner of ["plugins", "hooks"]) {
        for (const suffix of present) {
          expect(findings, name).toContainEqual(
            expect.objectContaining({ checkId: `${owner}.installs_${suffix}`, severity: "warn" }),
          );
        }
        for (const suffix of absent) {
          expect(
            findings.some(({ checkId }) => checkId === `${owner}.installs_${suffix}`),
            name,
          ).toBe(false);
        }
      }
    }
  });

  it("keeps install metadata precedence and reads hooks after plugin versions", async () => {
    const stateDir = await makeTmpDir("install-metadata-order");
    const pluginPath = path.join(stateDir, "custom-plugin");
    const hookPath = path.join(stateDir, "hooks", "test-hooks");
    await writePluginIndexInstallRecords(stateDir, {
      "voice-call": {
        source: "npm",
        spec: "@openclaw/voice-call",
        installPath: pluginPath,
        version: "0.9.0",
        resolvedVersion: "1.0.0",
      },
      "empty-version": {
        source: "npm",
        spec: "@openclaw/empty-version@1.0.0",
        integrity: "sha512-empty",
        version: "1.0.0",
        resolvedVersion: "",
      },
      "local-plugin": { source: "path", spec: "local-plugin", version: "1.0.0" },
    });
    writeHookInstalls(stateDir, {
      "old-hooks": { source: "npm", spec: "old-hooks", version: "1.0.0" },
    });

    const reads: string[] = [];
    await readInstalledPackageVersionMock.withImplementation(
      async (dir) => {
        reads.push(dir);
        if (dir === pluginPath) {
          writeHookInstalls(stateDir, {
            "test-hooks": {
              source: "npm",
              spec: "@openclaw/test-hooks",
              integrity: " ",
              version: "2.0.0",
            },
          });
          return "1.1.0";
        }
        return dir === hookPath ? "2.1.0" : undefined;
      },
      async () => {
        const findings = await runInstallMetadataAudit({}, stateDir);
        expect(reads).toEqual([
          path.join(stateDir, "extensions", "empty-version"),
          pluginPath,
          hookPath,
        ]);
        expect(findings.map(({ checkId }) => checkId)).toEqual(
          ["plugins", "hooks"].flatMap((owner) =>
            ["unpinned_npm_specs", "missing_integrity", "version_drift"].map(
              (suffix) => `${owner}.installs_${suffix}`,
            ),
          ),
        );
        expect(findings.map(({ detail }) => detail)).toEqual([
          "Unpinned plugin index install records:\n- voice-call (@openclaw/voice-call)",
          "Plugin index records missing integrity:\n- voice-call",
          "Detected plugin install metadata drift:\n- voice-call (recorded 1.0.0, installed 1.1.0)",
          "Unpinned hook install records:\n- test-hooks (@openclaw/test-hooks)",
          "Hook install records missing integrity:\n- test-hooks",
          "Detected hook install metadata drift:\n- test-hooks (recorded 2.0.0, installed 2.1.0)",
        ]);
        expect(findings.map(({ remediation }) => remediation)).toEqual([
          "Pin install specs to exact versions (for example, `@scope/pkg@1.2.3`) for higher supply-chain stability.",
          "Reinstall or update plugins to refresh install metadata with resolved integrity hashes.",
          "Stop the Gateway, run `openclaw plugins update --all` to refresh install metadata, then start the Gateway again, even if the update fails. Or reinstall the affected plugins.",
          "Pin hook install specs to exact versions (for example, `@scope/pkg@1.2.3`) for higher supply-chain stability.",
          "Reinstall or update hooks to refresh install metadata with resolved integrity hashes.",
          "Run `openclaw hooks update --all` (or reinstall affected hooks) to refresh install metadata.",
        ]);
      },
    );
  });

  it("evaluates phantom allowlist findings", async () => {
    const bundledStateDir = await makeTmpDir("phantom-bundled-excluded");
    await fs.mkdir(path.join(bundledStateDir, "extensions", "some-installed-plugin"), {
      recursive: true,
    });

    const bundledFindings = await runInstallMetadataAudit(
      {
        plugins: { allow: ["discord", "anthropic", "some-installed-plugin"] },
      },
      bundledStateDir,
    );
    expect(
      bundledFindings.find((finding) => finding.checkId === "plugins.allow_phantom_entries"),
    ).toBeUndefined();

    const reportedStateDir = await makeTmpDir("phantom-reported");
    await fs.mkdir(path.join(reportedStateDir, "extensions", "installed-plugin"), {
      recursive: true,
    });

    const reportedFindings = await runInstallMetadataAudit(
      {
        plugins: { allow: ["installed-plugin", "ghost-plugin-xyz"] },
      },
      reportedStateDir,
    );
    const phantomFinding = requireInstallFinding(reportedFindings, "plugins.allow_phantom_entries");
    expect(phantomFinding.severity).toBe("warn");
    expect(phantomFinding.detail).toContain("ghost-plugin-xyz");
    expect(phantomFinding.detail).not.toContain("installed-plugin");
  });

  it("ignores install backup and debris dirs when auditing installed plugin roots", async () => {
    const stateDir = await makeTmpDir("installed-plugin-debris");
    for (const name of [
      "live-plugin",
      ".openclaw-install-backups",
      "node_modules",
      "old-plugin.backup-20260502",
      "old-plugin.disabled.20260502",
      "old-plugin.bak",
    ]) {
      await fs.mkdir(path.join(stateDir, "extensions", name), { recursive: true });
    }

    const findings = await runInstallMetadataAudit({}, stateDir);

    const noAllowlist = requireInstallFinding(findings, "plugins.extensions_no_allowlist");
    expect(noAllowlist.detail).toContain("Found 1 extension(s)");
    expect(noAllowlist.remediation).toContain("also restricts bundled plugins");
    expect(noAllowlist.remediation).toContain("openclaw plugins list --enabled --verbose");

    const toolsReachable = requireInstallFinding(
      findings,
      "plugins.tools_reachable_permissive_policy",
    );
    expect(toolsReachable.detail).toContain("Enabled extension plugins: live-plugin.");
    expect(findings.map((finding) => finding.detail).join("\n")).not.toContain(
      ".openclaw-install-backups",
    );
  });
});

describe("security audit extension tool reachability findings", () => {
  it("evaluates extension tool reachability findings", async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-security-extensions-"));
    const home = path.join(fixtureRoot, "home");
    const stateDir = path.join(fixtureRoot, "shared-extensions-state");
    const isolatedEnv = createPathResolutionEnv(home, { OPENCLAW_HOME: home });
    const scopedEnv = Object.fromEntries(
      [
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "OPENCLAW_HOME",
        "OPENCLAW_STATE_DIR",
        "OPENCLAW_BUNDLED_PLUGINS_DIR",
      ].map((key) => [key, isolatedEnv[key]]),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
    try {
      await fs.mkdir(home, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(stateDir, "extensions", "some-plugin"), {
        recursive: true,
        mode: 0o700,
      });
      await withEnvAsync(scopedEnv, async () => {
        const reachable = "plugins.tools_reachable_permissive_policy";
        const declared = ["some_plugin_tool"];
        const allowed: OpenClawConfig = { plugins: { allow: ["some-plugin"] } };
        const grouped: OpenClawConfig = {
          ...allowed,
          tools: { profile: "coding", alsoAllow: ["group:plugins"] },
        };
        const cases: Array<
          [string, OpenClawConfig, string[] | undefined, string | false, string?]
        > = [
          ["no allowlist", {}, declared, "plugins.extensions_no_allowlist"],
          ["permissive", allowed, declared, reachable],
          [
            "agent scope",
            { ...allowed, agents: { entries: { ops: { tools: { profile: "full" } } } } },
            declared,
            reachable,
            "- agents.entries.ops",
          ],
          ["restrictive", { ...allowed, tools: { profile: "coding" } }, declared, false],
          ["plugin group", grouped, declared, reachable],
          ["missing contract", grouped, undefined, reachable],
          ["empty contract", allowed, [], false],
          [
            "concrete deny",
            { ...grouped, tools: { ...grouped.tools, deny: declared } },
            declared,
            false,
          ],
        ];
        for (const [name, cfg, tools, checkId, detail] of cases) {
          mockPluginTools.names = tools;
          const findings = await collectPluginsTrustFindings({ cfg, stateDir });
          if (checkId) {
            expect(findings, name).toContainEqual(
              expect.objectContaining({ checkId, severity: "warn" }),
            );
          } else {
            expect(
              findings.some((entry) => entry.checkId === reachable),
              name,
            ).toBe(false);
          }
          if (detail) {
            expect(findings.find((entry) => entry.checkId === reachable)?.detail).toContain(detail);
          }
        }
      });
    } finally {
      homedirSpy.mockRestore();
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });
});
