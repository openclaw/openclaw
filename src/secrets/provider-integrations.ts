/** Materializes trusted plugin secret-provider integrations into exec provider configs. */
import fs from "node:fs";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ManualExecSecretProviderConfig,
  PluginIntegrationSecretProviderConfig,
} from "../config/types.secrets.js";
import { openRootFileSync } from "../infra/boundary-file-read.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveRuntimeArgs } from "../infra/runtime-worker-url.js";
import { resolveWindowsNativeRedirect } from "../infra/windows-native-redirect.js";
import { normalizePluginsConfig, type NormalizedPluginsConfig } from "../plugins/config-state.js";
import { shouldRejectHardlinkedPluginFiles } from "../plugins/hardlink-policy.js";
import { isActivatedManifestOwner } from "../plugins/manifest-owner-policy.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginManifestSecretProviderIntegration } from "../plugins/manifest.js";
import { isValidSecretProviderAlias } from "./ref-contract.js";

/** Secret provider preset exposed by an active trusted plugin integration. */
type SecretProviderIntegrationPreset = {
  id: string;
  pluginId: string;
  providerAlias: string;
  displayName: string;
  description?: string;
  providerConfig: PluginIntegrationSecretProviderConfig;
};

type SecretProviderIntegrationResolution =
  | {
      ok: true;
      providerConfig: ManualExecSecretProviderConfig;
    }
  | {
      ok: false;
      reason: string;
    };

const NODE_COMMAND_PLACEHOLDER = "${node}";
const PLUGIN_INTEGRATION_PROVIDER_ID_MAX_LENGTH = 128;

function resolvePluginRelativePath(value: string, pluginRoot: string): string | undefined {
  const resolved = path.resolve(pluginRoot, value);
  return isPathInside(pluginRoot, resolved) ? resolved : undefined;
}

function resolveArg(arg: string, pluginRoot: string): string | undefined {
  if (!arg.startsWith("./") && !arg.startsWith("../")) {
    return arg;
  }
  return resolvePluginRelativePath(arg, pluginRoot);
}

function isSecurePosixPathStat(stat: fs.Stats): boolean {
  if (process.platform === "win32") {
    return true;
  }
  // Match plugin discovery, which already loads this plugin's code at the same modes:
  // group write is the default under user-private-group umasks (002), world write is not.
  if ((stat.mode & 0o002) !== 0) {
    return false;
  }
  if (typeof process.getuid !== "function" || typeof stat.uid !== "number") {
    return true;
  }
  const uid = process.getuid();
  return stat.uid === uid || stat.uid === 0;
}

function resolveNodeEntrypointArg(params: {
  args: readonly string[];
  pluginRoot: string;
  rejectHardlinks: boolean;
}): string | undefined {
  const entrypoint = params.args[0];
  if (!entrypoint?.startsWith("./")) {
    return undefined;
  }
  const resolved = resolvePluginRelativePath(entrypoint, params.pluginRoot);
  if (!resolved) {
    return undefined;
  }
  if (isEmbeddedStandaloneModule(resolved)) {
    return resolved;
  }
  try {
    const opened = openRootFileSync({
      absolutePath: resolved,
      rootPath: params.pluginRoot,
      boundaryLabel: "plugin root",
      rejectHardlinks: params.rejectHardlinks,
      symlinks: process.platform === "win32" ? "follow-parents-within-root" : "reject",
    });
    if (!opened.ok) {
      return undefined;
    }
    try {
      if (!isSecurePosixPathStat(opened.stat)) {
        return undefined;
      }
      // fs-safe owns alias admission; OpenClaw retains executable-parent trust policy.
      if (process.platform !== "win32") {
        for (let directory = path.dirname(opened.path); ; directory = path.dirname(directory)) {
          const stat = fs.lstatSync(directory);
          if (!stat.isDirectory() || !isSecurePosixPathStat(stat)) {
            return undefined;
          }
          if (directory === opened.rootRealPath) {
            break;
          }
        }
      }
      return opened.path;
    } finally {
      fs.closeSync(opened.fd);
    }
  } catch {
    return undefined;
  }
}

function materializeExecProviderConfig(
  integration: PluginManifestSecretProviderIntegration,
  record: PluginManifestRecord,
  env: NodeJS.ProcessEnv,
): ManualExecSecretProviderConfig | undefined {
  const pluginRoot = record.rootDir;
  if (integration.command !== NODE_COMMAND_PLACEHOLDER || !integration.args) {
    return undefined;
  }
  const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
    origin: record.origin,
    rootDir: pluginRoot,
    env,
  });
  const nodeEntrypoint = resolveNodeEntrypointArg({
    args: integration.args,
    pluginRoot,
    rejectHardlinks,
  });
  if (!nodeEntrypoint) {
    return undefined;
  }
  const tailArgs = integration.args
    .slice(1)
    .map((arg) => resolveArg(arg, pluginRoot))
    .filter((arg): arg is string => arg !== undefined);
  if (tailArgs.length !== integration.args.length - 1) {
    return undefined;
  }
  const redirect =
    record.origin === "bundled"
      ? resolveWindowsNativeRedirect(path.resolve(pluginRoot, "../../.."))
      : undefined;
  const runtimeArgs = redirect ? ["--import", redirect.preload] : resolveRuntimeArgs();
  const providerEnv = redirect
    ? {
        ...integration.env,
        OPENCLAW_NATIVE_APP_ROOT: redirect.appRoot,
        OPENCLAW_NATIVE_STAGED_ROOT: redirect.stagedRoot,
      }
    : integration.env;
  return {
    source: "exec",
    command: process.execPath,
    args: [...runtimeArgs, nodeEntrypoint, ...tailArgs],
    ...(integration.timeoutMs !== undefined ? { timeoutMs: integration.timeoutMs } : {}),
    ...(integration.noOutputTimeoutMs !== undefined
      ? { noOutputTimeoutMs: integration.noOutputTimeoutMs }
      : {}),
    ...(integration.maxOutputBytes !== undefined
      ? { maxOutputBytes: integration.maxOutputBytes }
      : {}),
    ...(integration.jsonOnly === false ? { jsonOnly: false } : {}),
    ...(providerEnv ? { env: providerEnv } : {}),
    ...(integration.passEnv ? { passEnv: integration.passEnv } : {}),
    // The Node placeholder needs both the executable and plugin entrypoint roots.
    trustedDirs: [...new Set([path.dirname(process.execPath), pluginRoot])],
  };
}

function canExposeSecretProviderIntegrations(params: {
  record: PluginManifestRecord;
  normalizedConfig: NormalizedPluginsConfig;
  config: OpenClawConfig;
}): boolean {
  if (params.record.origin !== "bundled" && params.record.origin !== "global") {
    return false;
  }
  return isActivatedManifestOwner({
    plugin: params.record,
    normalizedConfig: params.normalizedConfig,
    rootConfig: params.config,
  });
}

function integrationDisplayName(
  record: PluginManifestRecord,
  integrationId: string,
  integration: PluginManifestSecretProviderIntegration,
): string {
  return (
    normalizeOptionalString(integration.displayName) ??
    normalizeOptionalString(record.name) ??
    integrationId
  );
}

function isValidPluginIntegrationProviderId(value: string): boolean {
  return value.length > 0 && value.length <= PLUGIN_INTEGRATION_PROVIDER_ID_MAX_LENGTH;
}

export function isPluginIntegrationSecretProviderConfig(
  value: unknown,
): value is PluginIntegrationSecretProviderConfig {
  return (
    typeof value === "object" &&
    value !== null &&
    "source" in value &&
    value.source === "exec" &&
    "pluginIntegration" in value &&
    typeof value.pluginIntegration === "object" &&
    value.pluginIntegration !== null &&
    "pluginId" in value.pluginIntegration &&
    typeof value.pluginIntegration.pluginId === "string" &&
    value.pluginIntegration.pluginId.trim().length > 0 &&
    "integrationId" in value.pluginIntegration &&
    typeof value.pluginIntegration.integrationId === "string" &&
    value.pluginIntegration.integrationId.trim().length > 0
  );
}

/** Materializes an active trusted plugin secret-provider integration into an exec provider. */
export function resolveSecretProviderIntegrationConfig(params: {
  manifestRegistry: Pick<PluginManifestRegistry, "plugins">;
  providerAlias: string;
  providerConfig: PluginIntegrationSecretProviderConfig;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): SecretProviderIntegrationResolution {
  const config = params.config ?? {};
  const normalizedConfig = normalizePluginsConfig(config.plugins);
  const env = params.env ?? process.env;
  const { pluginId, integrationId } = params.providerConfig.pluginIntegration;
  if (!isValidSecretProviderAlias(params.providerAlias)) {
    return {
      ok: false,
      reason: `provider alias "${params.providerAlias}" is invalid`,
    };
  }
  const record = params.manifestRegistry.plugins.find((candidate) => candidate.id === pluginId);
  if (!record) {
    return {
      ok: false,
      reason: `plugin "${pluginId}" is not installed`,
    };
  }
  if (!canExposeSecretProviderIntegrations({ record, normalizedConfig, config })) {
    return {
      ok: false,
      reason: `plugin "${pluginId}" is not active or is not from a trusted install origin`,
    };
  }
  const integration = record.secretProviderIntegrations?.[integrationId];
  if (!integration) {
    return {
      ok: false,
      reason: `plugin "${record.id}" does not declare secret provider integration "${integrationId}"`,
    };
  }
  const materialized = materializeExecProviderConfig(integration, record, env);
  if (!materialized) {
    return {
      ok: false,
      reason: `plugin "${record.id}" integration "${integrationId}" could not be materialized`,
    };
  }
  return {
    ok: true,
    providerConfig: materialized,
  };
}

/** Lists plugin secret-provider presets available to interactive configure flows. */
export function listSecretProviderIntegrationPresets(params: {
  manifestRegistry: Pick<PluginManifestRegistry, "plugins">;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): SecretProviderIntegrationPreset[] {
  const presets: SecretProviderIntegrationPreset[] = [];
  const config = params.config ?? {};
  const normalizedConfig = normalizePluginsConfig(config.plugins);
  const env = params.env ?? process.env;
  for (const record of params.manifestRegistry.plugins) {
    if (!canExposeSecretProviderIntegrations({ record, normalizedConfig, config })) {
      continue;
    }
    for (const [integrationId, integration] of Object.entries(
      record.secretProviderIntegrations ?? {},
    )) {
      const providerAlias = normalizeOptionalString(integration.providerAlias) ?? integrationId;
      if (
        !isValidSecretProviderAlias(providerAlias) ||
        !isValidPluginIntegrationProviderId(record.id) ||
        !isValidPluginIntegrationProviderId(integrationId)
      ) {
        continue;
      }
      const providerConfig = materializeExecProviderConfig(integration, record, env);
      if (!providerConfig) {
        continue;
      }
      presets.push({
        id: integrationId,
        pluginId: record.id,
        providerAlias,
        displayName: integrationDisplayName(record, integrationId, integration),
        ...(integration.description ? { description: integration.description } : {}),
        providerConfig: {
          source: "exec",
          pluginIntegration: { pluginId: record.id, integrationId },
        },
      });
    }
  }
  return presets.toSorted((left, right) =>
    `${left.displayName}:${left.providerAlias}`.localeCompare(
      `${right.displayName}:${right.providerAlias}`,
    ),
  );
}
