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

  it.each([false, true])(
    "reports install health without mutation (deferred=%s)",
    async (deferred) => {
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
      // Isolate formatter assertions from an inherited OPENCLAW_CONTAINER_HINT so
      // the bare and profiled repair commands match the expected strings.
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        expect(configuredPluginInstallIssueToHealthFinding(issue)).toMatchObject({
          checkId: "core/doctor/configured-plugin-installs",
          severity: "warning",
          target: pluginId,
          ...(deferred
            ? { path: installPath }
            : { fixHint: "Run `openclaw doctor --fix` to install @openclaw/plugin-matrix." }),
        });
        expect(configuredPluginInstallIssueToRepairEffect(issue)).toEqual({
          kind: "package",
          action: deferred
            ? "would-defer-configured-plugin-install-repair"
            : "would-install-configured-plugin",
          target: pluginId,
          dryRunSafe: deferred,
        });
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        expect(configuredPluginInstallIssueToHealthFinding(issue).fixHint).toBe(
          deferred
            ? "Rerun `openclaw --profile work doctor --fix` after the package update completes."
            : "Run `openclaw --profile work doctor --fix` to install @openclaw/plugin-matrix.",
        );
        // formatRecoveryCommand preserves an explicit default profile so a pasted
        // repair command does not fall back to an exported OPENCLAW_PROFILE.
        vi.stubEnv("OPENCLAW_PROFILE", "default");
        expect(configuredPluginInstallIssueToHealthFinding(issue).fixHint).toBe(
          deferred
            ? "Rerun `openclaw --profile default doctor --fix` after the package update completes."
            : "Run `openclaw --profile default doctor --fix` to install @openclaw/plugin-matrix.",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  const clawhub = "clawhub:demo@1.2.3",
    npm = "@example/demo@1.2.3";
  it.each([
    ["clawhub", "clawhub:demo@latest", clawhub, clawhub, clawhub],
    ["npm", npm, undefined, npm, `npm:${npm}`],
    ["clawhub", undefined, undefined, undefined, undefined],
  ] as const)(
    "preserves empty-project identity: %s %s",
    async (source, spec, resolvedSpec, installSpec, command) => {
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
      // Isolate formatter assertions from an inherited OPENCLAW_CONTAINER_HINT.
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      try {
        expect(configuredPluginInstallIssueToHealthFinding(issue)).toMatchObject({
          target: "demo",
          source,
          fixHint: command
            ? `Run \`openclaw plugins install ${command} --force\` to reinstall the configured plugin package.`
            : "Run `openclaw doctor --fix` to repair the configured plugin install. An exact reinstall command is unavailable because the install record has no package spec.",
        });
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        expect(configuredPluginInstallIssueToHealthFinding(issue).fixHint).toBe(
          command
            ? `Run \`openclaw --profile work plugins install ${command} --force\` to reinstall the configured plugin package.`
            : "Run `openclaw --profile work doctor --fix` to repair the configured plugin install. An exact reinstall command is unavailable because the install record has no package spec.",
        );
        // The reinstall branch keeps the explicit default profile too.
        vi.stubEnv("OPENCLAW_PROFILE", "default");
        expect(configuredPluginInstallIssueToHealthFinding(issue).fixHint).toBe(
          command
            ? `Run \`openclaw --profile default plugins install ${command} --force\` to reinstall the configured plugin package.`
            : "Run `openclaw --profile default doctor --fix` to repair the configured plugin install. An exact reinstall command is unavailable because the install record has no package spec.",
        );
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
