import { formatCliCommand } from "../cli/command-format.js";
import { quietPluginJsonLogger as logger } from "../cli/plugins-json-logger.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { projectLegacyConfigForUpdateAdmission } from "../commands/doctor-automatic-heartbeat-repair.js";
import { bulkSessionSources } from "../commands/doctor-session-sqlite-bulk.js";
import { planLegacyConfigWithPluginContracts } from "../commands/doctor/legacy-config-repair.js";
import { createConfigIO } from "../config/io.factory.js";
import * as io from "../config/io.read-helpers.js";
import { configRepairMountRefusal, resolveConfigIncludeWriteBoundary } from "../config/mutate.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveAllAgentSessionStoreCandidateTargetsSync } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { formatErrorMessage } from "../infra/errors.js";
import { findGitRoot } from "../infra/git-root.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { isConfiguredPluginPathDiagnosticCode } from "../plugins/discovery-availability.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import { getPersistedInstalledPluginIndexCacheEntry } from "../plugins/installed-plugin-index-record-state.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { buildPluginRegistrySnapshotReport } from "../plugins/status-snapshot.js";
import * as state from "../state/artifact-preserving-state-reads.js";
import { isUpgradeRestorePath, preflightStateUpgrade } from "../state/state-upgrade-databases.js";
import { resolveRuntimeServiceBuildProvenance, VERSION } from "../version.js";
import { restoreBundledFiles } from "./bundled-files.js";

type ReleaseSurface = { plugin: string; surface: string; error?: string };
export type CheckReleaseResult = {
  ok: boolean;
  reason?: string;
  surfaces: ReleaseSurface[];
  warnings?: { code: string; message: string }[];
};

export const checkRelease = () => state.withLiveStateReads(checkCandidate);

async function checkCandidate(): Promise<CheckReleaseResult> {
  const env = { ...process.env };
  const surfaces: ReleaseSurface[] = [];
  const warnings: NonNullable<CheckReleaseResult["warnings"]> = [];
  const refuse = (reason: string) => ({ ok: false, reason, surfaces, warnings });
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
    const deps = io.normalizeConfigIoDeps({ env, observe: false });
    const configPath = io.resolveConfigPathForDeps(deps);
    const parsed = io.parseConfigJson5(io.readConfigFileIfPresent(deps, configPath) ?? "{}");
    if (!parsed.ok) {
      return refuse(`config-invalid: ${parsed.error}`);
    }
    const included = io.resolveConfigIncludesForRead(parsed.parsed, configPath, deps);
    const { resolvedConfigRaw } = io.resolveConfigForRead(included, env);
    const validated = validateConfigObjectRaw(resolvedConfigRaw, { env });
    let config: OpenClawConfig | undefined;
    if (validated.ok) {
      config = validated.config;
    } else {
      const opts = { env, configPath, observe: false, pluginValidation: "core-only" } as const;
      const reader = createConfigIO(opts);
      const { snapshot, writeOptions } = await reader.readConfigFileSnapshotForWrite();
      if (snapshot.includedPaths?.length) {
        const params = { config: snapshot.sourceConfig, env, surface: "configRepair" } as const;
        const contracts = await state.withArtifactPreservingStateReads(() =>
          readPluginDoctorContracts(params),
        );
        const plan = planLegacyConfigWithPluginContracts(contracts, snapshot, writeOptions);
        if (plan?.changes.length) {
          const { nextConfig } = plan;
          const boundary = resolveConfigIncludeWriteBoundary({ snapshot, nextConfig });
          const include =
            boundary && writeOptions.includeFileTargetsForWrite?.[boundary.includePath];
          if (include && !isUpgradeRestorePath(resolveStateDir(env), include)) {
            return refuse(
              `The release trial cannot restore changed included config ${include}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`,
            );
          }
          config = plan.config;
        }
      } else {
        config = await projectLegacyConfigForUpdateAdmission(snapshot, env, false);
      }
      if (!config) {
        return refuse(
          `config-invalid: ${validated.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
        );
      }
      const mountRefusal = configRepairMountRefusal(snapshot.path);
      if (mountRefusal) {
        return refuse(mountRefusal);
      }
    }
    const { metadataRows, registeredAgents } = await preflightStateUpgrade(env, config);
    const stores = { env, registeredDatabases: registeredAgents };
    const candidates = resolveAllAgentSessionStoreCandidateTargetsSync(config, stores);
    const bulk = bulkSessionSources(candidates);
    const doctor = bulk && (await import("../commands/doctor-session-sqlite-targets.js"));
    if (doctor?.needsOfflineSessionImport(candidates, config, env)) {
      const owner = (await readInstallOwner(root))?.owner;
      const app = owner === "macos-app" || owner === "desktop-app";
      let cli = formatCliCommand("openclaw", env);
      if (app) {
        const runtime = `${quoteCliArg(process.execPath)} ${quoteCliArg(`${root}/openclaw.mjs`)}`;
        cli = cli.replace("openclaw", () => runtime);
      }
      const command = `${cli} doctor --session-sqlite import --session-sqlite-all-agents`;
      const build = resolveRuntimeServiceBuildProvenance();
      const git = root && findGitRoot(root, { maxDepth: 1 });
      const published = build?.buildId.startsWith(`${VERSION}-release-`);
      const source = published ? `openclaw@${VERSION}` : "./openclaw.tgz";
      const steps = [
        "Your chat history is too large to import during an update.",
        "Use the service account and its OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH for every step.",
        `Run \`${cli} gateway stop\` when you can take OpenClaw offline.`,
        app
          ? `Use the bundled Doctor to back up and import your chats with \`${command}\`.`
          : git
            ? `In a separate checkout of ${build?.commit ?? "the new version"}, run \`pnpm install --frozen-lockfile\` and \`pnpm ${command}\` to back up and import your chats.`
            : `${published ? "" : "Save the update package as openclaw.tgz in an empty folder and run the import there. "}Use the new Doctor to back up and import your chats with \`npm exec --package=${source} -- ${command}\`.`,
        "If interrupted, repeat the import. After it succeeds, start OpenClaw and retry the update.",
        "Learn more at https://docs.openclaw.ai/cli/doctor/sqlite-maintenance#large-chat-histories",
      ];
      return refuse(steps.join(" "));
    }
    return await withPluginCache(createPluginCache(), async () => {
      const metadata = (key: string) => metadataRows.find((row) => row.state_key === key);
      const activate = await prepareBundledDiscoveryMode(env, async () =>
        metadata("plugins.bundledDiscovery"),
      );
      activate();
      getPersistedInstalledPluginIndexCacheEntry({ env }, () => metadata("plugins.installedIndex"));
      const report = state.withArtifactPreservingStateReads(() =>
        buildPluginRegistrySnapshotReport({ config, env, logger }),
      );
      for (const { id: plugin, error } of report.plugins) {
        surfaces.push({ plugin, surface: "manifest", ...(error && { error }) });
      }
      for (const diagnostic of [...report.diagnostics, ...report.registryDiagnostics]) {
        const { code, message } = diagnostic;
        if (diagnostic.level === "warn" && isConfiguredPluginPathDiagnosticCode(code)) {
          warnings.push({ code, message });
        }
        if (diagnostic.level === "error") {
          const plugin = diagnostic.pluginId ?? "core";
          surfaces.push({ plugin, surface: "inventory", error: message });
        }
      }
      const coreError = surfaces.find((surface) => surface.plugin === "core" && surface.error);
      return coreError ? refuse(coreError.error!) : { ok: true, surfaces, warnings };
    });
  } catch (error) {
    return refuse(formatErrorMessage(error));
  }
}
