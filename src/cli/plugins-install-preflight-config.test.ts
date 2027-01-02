import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestConfigSnapshot } from "../commands/test-runtime-config-helpers.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import {
  loadConfigForInstall,
  resolvePluginInstallInvalidConfigPolicy,
  type PluginInstallRequestContext,
} from "../plugins/install-config.js";
import { writeFixtureJsonSync } from "./cli-fixtures.test-support.js";
import { allowsPluginInstallConfigRecovery } from "./plugin-install-config-policy.js";
import { resolvePluginInstallPreflight } from "./plugins-install-preflight.js";

const mocks = vi.hoisted(() => ({
  bundled: new Map<string, import("../plugins/bundled-sources.js").BundledPluginSource>(),
  snapshot: vi.fn<() => ConfigFileSnapshot>(),
}));

vi.mock("../plugins/bundled-sources.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/bundled-sources.js")>();
  return {
    ...actual,
    findBundledPluginSource: ({ lookup }: Parameters<typeof actual.findBundledPluginSource>[0]) =>
      actual.findBundledPluginSourceInMap({ bundled: mocks.bundled, lookup }),
    getProcessBundledPluginSources: () => mocks.bundled,
  };
});
vi.mock("../plugins/marketplace.js", () => ({
  resolveMarketplaceInstallShortcut: async () => null,
}));
vi.mock("../config/config.js", () => ({
  readConfigFileSnapshotForWrite: async () => ({
    snapshot: mocks.snapshot(),
    writeOptions: {},
  }),
}));

describe("selected bundled install config recovery", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each([
    ...["fixture-recovery", "@fixture/recovery", "@fixture/recovery@1.2.3"].flatMap((raw) =>
      [true, false].map((allowInvalidConfigRecovery) => ({
        raw,
        allowInvalidConfigRecovery,
        bundled: false,
      })),
    ),
    { raw: "fixture-recovery", allowInvalidConfigRecovery: true, bundled: true },
  ])(
    "uses selected metadata for $raw (recovery=$allowInvalidConfigRecovery, bundled=$bundled)",
    async ({ raw, allowInvalidConfigRecovery, bundled }) => {
      const root = tempDirs.make("plugin-preflight-config-");
      const pluginId = "fixture-recovery";
      const localPath = path.join(root, "bundled", pluginId);
      fs.mkdirSync(localPath, { recursive: true });
      writeFixtureJsonSync(path.join(localPath, "package.json"), {
        name: "@fixture/recovery",
        openclaw: { install: { allowInvalidConfigRecovery } },
      });
      writeFixtureJsonSync(path.join(localPath, "openclaw.plugin.json"), {
        id: pluginId,
        configSchema: { type: "object", properties: {} },
      });
      mocks.bundled.clear();
      mocks.bundled.set(pluginId, { pluginId, localPath, npmSpec: "@fixture/recovery" });
      const config = { channels: { [pluginId]: { token: "preserved" } } };
      const snapshot = createTestConfigSnapshot(config);
      mocks.snapshot.mockReturnValue({
        ...snapshot,
        parsed: config,
        valid: false,
        issues: [{ path: `channels.${pluginId}`, message: `unknown channel id: ${pluginId}` }],
      });

      const selectsBundle = raw === pluginId;
      const allowsRecovery = selectsBundle && allowInvalidConfigRecovery;
      const assertAdmission = async (request: PluginInstallRequestContext | null) => {
        expect(request).not.toBeNull();
        if (!request) {
          throw new Error("Missing install request");
        }
        expect(request.rawSpec).toBe(raw);
        expect(resolvePluginInstallInvalidConfigPolicy(request)).toBe(
          allowsRecovery ? "allow-plugin-recovery" : "deny",
        );
        if (allowsRecovery) {
          await expect(loadConfigForInstall(request)).resolves.toMatchObject({ config });
        } else {
          await expect(loadConfigForInstall(request)).rejects.toThrow("Config invalid");
        }
      };
      using cwd = bundled ? vi.spyOn(process, "cwd").mockReturnValue(root) : null;
      if (cwd) {
        fs.mkdirSync(path.join(root, pluginId));
        await expect(
          resolvePluginInstallPreflight({ raw, opts: {}, allowInstallPolicyWarningPrompt: false }),
        ).resolves.toMatchObject({ sourcePlan: { request: { source: "local" } } });
      }
      const argv = [
        "node",
        "openclaw",
        "plugins",
        "install",
        ...(bundled ? ["--bundled"] : []),
        raw,
      ];
      const program = new Command();
      program
        .command("plugins")
        .command("install")
        .argument("<spec>")
        .option("--bundled")
        .hook("preAction", (_command, actionCommand) => {
          expect(allowsPluginInstallConfigRecovery(actionCommand)).toBe(allowsRecovery);
        })
        .action(async () => {
          const preflight = await resolvePluginInstallPreflight({
            raw,
            opts: { bundled },
            allowInstallPolicyWarningPrompt: false,
          });
          expect(preflight.ok).toBe(true);
          if (!preflight.ok) {
            throw new Error(preflight.error);
          }
          expect(preflight.sourcePlan?.request).toEqual(
            selectsBundle
              ? { source: "bundled", pluginId, spec: raw }
              : {
                  source: "clawhub",
                  packageName: "@fixture/recovery",
                  version: raw.endsWith("@1.2.3") ? "1.2.3" : undefined,
                  mode: "install",
                },
          );
          await assertAdmission(preflight.request);
        });
      await program.parseAsync(argv);
    },
  );
});
