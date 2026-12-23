import path from "node:path";
import { quietPluginJsonLogger } from "../cli/plugins-json-logger.js";
import { projectLegacyConfigForUpdateAdmission } from "../commands/doctor-automatic-heartbeat-repair.js";
import { planLegacyConfigWithPluginContracts } from "../commands/doctor/legacy-config-repair.js";
import { createConfigIO } from "../config/io.factory.js";
import {
  containsConfigIncludeDirective,
  normalizeConfigIoDeps,
  parseConfigJson5,
  readConfigFileIfPresent,
  resolveConfigForRead,
  resolveConfigIncludesForRead,
  resolveConfigPathForDeps,
} from "../config/io.read-helpers.js";
import { configRepairMountRefusal, resolveConfigIncludeWriteBoundary } from "../config/mutate.js";
import { resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { isConfiguredPluginPathDiagnosticCode } from "../plugins/discovery-availability.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import { getPersistedInstalledPluginIndexCacheEntry } from "../plugins/installed-plugin-index-record-state.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { buildPluginRegistrySnapshotReport } from "../plugins/status-snapshot.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { isUpgradeRestorePath, preflightStateUpgrade } from "../state/state-upgrade-databases.js";
import { shouldCheckLegacyWebFetchProvider } from "../web-fetch/provider-selection.js";
import { restoreBundledFiles } from "./bundled-files.js";

type ReleaseSurface = { plugin: string; surface: string; error?: string };
export type CheckReleaseResult = {
  ok: boolean;
  reason?: string;
  surfaces: ReleaseSurface[];
  warnings?: { code: string; message: string }[];
};

export async function checkRelease(): Promise<CheckReleaseResult> {
  const env = { ...process.env };
  const surfaces: ReleaseSurface[] = [];
  const warnings: NonNullable<CheckReleaseResult["warnings"]> = [];
  const refuse = (reason: string): CheckReleaseResult => ({
    ok: false,
    reason,
    surfaces,
    warnings,
  });
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (root) {
    try {
      await restoreBundledFiles(root);
    } catch (error) {
      return refuse(
        `its bundled packages were changed while it was staged and could not be restored: ${formatErrorMessage(error)}`,
      );
    }
  }
  try {
    const deps = normalizeConfigIoDeps({ env, observe: false });
    const configPath = resolveConfigPathForDeps(deps);
    const raw = readConfigFileIfPresent(deps, configPath);
    const parsed = parseConfigJson5(raw ?? "{}");
    if (!parsed.ok) {
      return refuse(`config-invalid: ${parsed.error}`);
    }
    const included = resolveConfigIncludesForRead(parsed.parsed, configPath, deps);
    const { resolvedConfigRaw } = resolveConfigForRead(included, env);
    const validated = validateConfigObjectRaw(resolvedConfigRaw, { env });
    let config: OpenClawConfig;
    if (validated.ok) {
      config = validated.config;
    } else {
      const { snapshot, writeOptions } = await createConfigIO({
        env,
        configPath,
        observe: false,
        pluginValidation: "core-only",
      }).readConfigFileSnapshotForWrite();
      const projected = await withArtifactPreservingStateReads(async () => {
        if (!snapshot.includedPaths?.length) {
          return projectLegacyConfigForUpdateAdmission(snapshot, env, false);
        }
        const plan = planLegacyConfigWithPluginContracts(
          await readPluginDoctorContracts({
            config: snapshot.sourceConfig,
            env,
            surface: "configRepair",
          }),
          snapshot,
          writeOptions,
        );
        if (!plan?.changes.length) {
          return undefined;
        }
        const boundary = resolveConfigIncludeWriteBoundary({
          snapshot,
          nextConfig: plan.nextConfig,
        });
        const includeTarget =
          boundary && writeOptions.includeFileTargetsForWrite?.[boundary.includePath];
        if (
          includeTarget &&
          !isUpgradeRestorePath(path.resolve(resolveStateDir(env)), includeTarget)
        ) {
          throw new Error(
            `The release trial cannot restore changed included config ${includeTarget}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`,
          );
        }
        return plan.config;
      });
      if (!projected) {
        return refuse(
          `config-invalid: ${validated.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
        );
      }
      const mountRefusal = configRepairMountRefusal(snapshot.path);
      if (mountRefusal) {
        return refuse(mountRefusal);
      }
      config = projected;
    }
    const { metadataRows, stateAppVersion } = await preflightStateUpgrade(env, config);
    return await withPluginCache(createPluginCache(), async () => {
      const activateDiscovery = await prepareBundledDiscoveryMode(env, async () =>
        metadataRows.find((row) => row.state_key === "plugins.bundledDiscovery"),
      );
      activateDiscovery();
      getPersistedInstalledPluginIndexCacheEntry({ env }, () =>
        metadataRows.find((row) => row.state_key === "plugins.installedIndex"),
      );
      return withArtifactPreservingStateReads(async () => {
        if (
          raw &&
          shouldCheckLegacyWebFetchProvider(config, stateAppVersion) &&
          (containsConfigIncludeDirective(parsed.parsed) ||
            resolveIsConfigReadOnly(env) ||
            configRepairMountRefusal(configPath))
        ) {
          const { preserveLegacyWebFetchProvider } = await import("./legacy-web-fetch-provider.js");
          const repair = await preserveLegacyWebFetchProvider(config, env, stateAppVersion ?? null);
          const provider = repair.config.tools?.web?.fetch?.provider;
          if (repair.changes.length && provider) {
            return refuse(
              `The fetch fallback cannot be saved automatically in this config. In the authoritative config, set tools.web.fetch.provider to ${JSON.stringify(provider)} before retrying the update. Nothing live was changed.`,
            );
          }
        }
        const report = buildPluginRegistrySnapshotReport({
          config,
          env,
          logger: quietPluginJsonLogger,
        });
        for (const plugin of report.plugins) {
          surfaces.push({
            plugin: plugin.id,
            surface: "manifest",
            ...(plugin.error ? { error: plugin.error } : {}),
          });
        }
        for (const diagnostic of [...report.diagnostics, ...report.registryDiagnostics]) {
          if (
            diagnostic.level === "warn" &&
            isConfiguredPluginPathDiagnosticCode(diagnostic.code)
          ) {
            warnings.push({ code: diagnostic.code, message: diagnostic.message });
          }
          if (diagnostic.level === "error") {
            surfaces.push({
              plugin: diagnostic.pluginId ?? "core",
              surface: "inventory",
              error: diagnostic.message,
            });
          }
        }
        const coreError = surfaces.find((surface) => surface.plugin === "core" && surface.error);
        return coreError ? refuse(coreError.error!) : { ok: true, surfaces, warnings };
      });
    });
  } catch (error) {
    return refuse(formatErrorMessage(error));
  }
}
