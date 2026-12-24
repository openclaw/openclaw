import "./missing-configured-plugin-install.suite.test-support.js";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.js";
import { channelPluginEntry } from "./missing-configured-plugin-install.test-helpers.js";

const { mocks, testEnv, tempDirs, setupPluginInstallSuite } =
  await import("./missing-configured-plugin-install.suite.test-support.js");
const {
  configuredPluginInstallIssueToHealthFinding,
  configuredPluginInstallIssueToRepairEffect,
  detectConfiguredPluginInstallHealthIssues,
} = await import("./missing-configured-plugin-install.js");

async function detect(cfg: OpenClawConfig, env = testEnv) {
  const issues = await detectConfiguredPluginInstallHealthIssues({ cfg, env });
  for (const mock of [
    mocks.installPluginFromClawHub,
    mocks.installPluginFromNpmSpec,
    mocks.resolveNpmSpecMetadata,
    mocks.writePersistedInstalledPluginIndexInstallRecordsWithLease,
  ]) {
    expect(mock).not.toHaveBeenCalled();
  }
  return issues;
}

describe("configured plugin install health findings", () => {
  setupPluginInstallSuite();

  it.each([
    [false, undefined],
    [true, undefined],
    [false, "work"],
    [false, "default"],
  ] as const)(
    "reports install health without mutation (deferred=%s)",
    async (deferred, profile) => {
      const pluginId = deferred ? "discord" : "matrix";
      const npmSpec = deferred ? "@openclaw/discord" : "@openclaw/plugin-matrix";
      const installPath = path.resolve("/missing/discord");
      if (deferred) {
        mocks.loadInstalledPluginIndexInstallRecords.mockResolvedValue({
          discord: { source: "npm", spec: npmSpec, installPath },
        });
      }
      mocks.listChannelPluginCatalogEntries.mockReturnValue([
        deferred
          ? channelPluginEntry({ id: pluginId, label: "Discord", npmSpec })
          : {
              id: pluginId,
              pluginId,
              meta: { label: "Matrix" },
              install: { npmSpec, expectedIntegrity: "sha512-test" },
              trustedSourceLinkedOfficialInstall: true,
            },
      ]);
      const cfg: OpenClawConfig = deferred
        ? {
            plugins: { entries: { [pluginId]: { enabled: true } } },
            channels: { discord: { enabled: true } },
          }
        : {
            update: { channel: "beta" },
            channels: { matrix: { enabled: true, homeserver: "https://matrix.example.org" } },
          };
      const env = deferred
        ? {
            ...testEnv,
            OPENCLAW_UPDATE_IN_PROGRESS: "1",
            OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: "1",
          }
        : testEnv;

      const issue = expectDefined((await detect(cfg, env))[0], "health issue");
      expect(issue).toEqual(
        deferred
          ? { kind: "deferred-package-manager-repair", pluginId, installPath }
          : { kind: "missing-install-record", pluginId, installSpec: npmSpec },
      );
      const recovery = `openclaw${profile ? ` --profile ${profile}` : ""} doctor --fix`;
      vi.stubEnv("OPENCLAW_PROFILE", "other");
      try {
        expect(
          configuredPluginInstallIssueToHealthFinding(issue, { OPENCLAW_PROFILE: profile }),
        ).toMatchObject({
          checkId: "core/doctor/configured-plugin-installs",
          severity: "warning",
          target: pluginId,
          ...(deferred
            ? {
                path: installPath,
                fixHint: `Rerun \`${recovery}\` after the package update completes.`,
              }
            : {
                fixHint: `Run \`${recovery}\` to install @openclaw/plugin-matrix.`,
              }),
        });
        for (const [kind, action] of [
          ["stale-version-bound-runtime", "refresh the configured runtime plugin."],
          ["stale-channel-config-descriptor", "repair the configured plugin install metadata."],
        ] as const) {
          expect(
            configuredPluginInstallIssueToHealthFinding(
              { kind, pluginId },
              { OPENCLAW_PROFILE: profile },
            ),
          ).toMatchObject({ fixHint: `Run \`${recovery}\` to ${action}` });
        }
      } finally {
        vi.unstubAllEnvs();
      }
      expect(configuredPluginInstallIssueToRepairEffect(issue)).toEqual({
        kind: "package",
        action: deferred
          ? "would-defer-configured-plugin-install-repair"
          : "would-install-configured-plugin",
        target: pluginId,
        dryRunSafe: deferred,
      });
    },
  );

  const clawhub = "clawhub:demo@1.2.3",
    npm = "@example/demo@1.2.3";
  it.each([
    ["clawhub", "clawhub:demo@latest", clawhub, clawhub, clawhub, undefined],
    ["npm", npm, undefined, npm, `npm:${npm}`, undefined],
    ["clawhub", undefined, undefined, undefined, undefined, undefined],
    ["npm", npm, undefined, npm, `npm:${npm}`, "work"],
    ["clawhub", undefined, undefined, undefined, undefined, "default"],
  ] as const)(
    "preserves empty-project identity: %s %s",
    async (source, spec, resolvedSpec, installSpec, command, profile) => {
      const installPath = tempDirs.make("openclaw-doctor-empty-plugin-");
      mocks.loadInstalledPluginIndexInstallRecords.mockResolvedValue({
        demo: {
          source,
          spec,
          resolvedSpec,
          installPath,
        },
      });
      mocks.listChannelPluginCatalogEntries.mockReturnValue([
        channelPluginEntry({ id: "demo", label: "Demo", npmSpec: "@example/catalog-demo" }),
      ]);

      const issues = await detect({
        plugins: { entries: { demo: { enabled: true } } },
        channels: { demo: { enabled: true } },
      });

      const issue = expectDefined(issues[0], "missing payload issue");
      const prefix = `openclaw${profile ? ` --profile ${profile}` : ""}`;
      vi.stubEnv("OPENCLAW_PROFILE", "other");
      try {
        expect(
          configuredPluginInstallIssueToHealthFinding(issue, { OPENCLAW_PROFILE: profile }),
        ).toMatchObject({
          target: "demo",
          source,
          fixHint: command
            ? `Run \`${prefix} plugins install ${command} --force\` to reinstall the configured plugin package.`
            : `Run \`${prefix} doctor --fix\` to repair the configured plugin install. An exact reinstall command is unavailable because the install record has no package spec.`,
        });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(issues).toEqual([
        {
          kind: "missing-installed-payload",
          pluginId: "demo",
          installPath,
          installSpec,
          installSource: source,
        },
      ]);
    },
  );

  it.each([undefined, "1"])(
    "reports install candidates only outside Nix mode (OPENCLAW_NIX_MODE=%s)",
    async (nixMode) => {
      const installPath = path.resolve("/missing/discord");
      mocks.loadInstalledPluginIndexInstallRecords.mockResolvedValue({
        discord: { source: "npm", spec: "@openclaw/discord", installPath },
      });
      mocks.listChannelPluginCatalogEntries.mockReturnValue([
        channelPluginEntry({ id: "discord", label: "Discord", npmSpec: "@openclaw/discord" }),
        channelPluginEntry({ id: "matrix", label: "Matrix", npmSpec: "@openclaw/plugin-matrix" }),
      ]);

      const issues = await detect(
        {
          plugins: { entries: { discord: { enabled: true }, matrix: { enabled: true } } },
          channels: {
            discord: { enabled: true },
            matrix: { enabled: true, homeserver: "https://matrix.example.org" },
          },
        },
        { ...testEnv, OPENCLAW_NIX_MODE: nixMode },
      );

      expect(issues).toEqual([
        {
          kind: "missing-installed-payload",
          pluginId: "discord",
          installPath,
          installSpec: "@openclaw/discord",
          installSource: "npm",
        },
        ...(nixMode
          ? []
          : [
              {
                kind: "missing-install-record",
                pluginId: "matrix",
                installSpec: "@openclaw/plugin-matrix",
              },
            ]),
      ]);
    },
  );
});
