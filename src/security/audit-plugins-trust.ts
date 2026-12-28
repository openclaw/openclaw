import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { listAgentEntries } from "../agents/agent-scope-config.js";
import { resolveChannelAccount } from "../channels/account-resolution.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../channels/plugins/read-only.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { inspectReadOnlyChannelAccount } from "../channels/read-only-account-inspect.js";
import { resolveNativeSkillsEnabled } from "../config/commands.js";
import type { OpenClawConfig } from "../config/config.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import type { InstallRecordBase } from "../config/zod-schema.installs.js";
import { readHookInstalls } from "../hooks/installs.js";
import {
  isPinnedRegistrySpec,
  readInstalledPackageVersion,
} from "../infra/package-update-utils.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import {
  normalizePluginsConfigWithResolverCore,
  type NormalizePluginId,
} from "../plugins/config-normalization-shared.js";
import {
  resolveEffectivePluginActivationState,
  resolveMemorySlotDecision,
  withContextEngineOwner,
} from "../plugins/config-state.js";
import { loadPluginManifestRegistryForInstalledIndex } from "../plugins/manifest-registry-installed.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.types.js";
import { formatOfflinePluginUpdateHint } from "../plugins/offline-plugin-update-hint.js";
import {
  createPluginRegistryIdNormalizer,
  loadPluginRegistrySnapshot,
  type PluginRegistryRecord,
  type PluginRegistrySnapshot,
} from "../plugins/plugin-registry.js";
import { resolveUserPath } from "../utils.js";
import type { SecurityAuditFinding } from "./audit.types.js";
import { listInstalledPluginDirs } from "./installed-plugin-dirs.js";

function readChannelCommandSetting(cfg: OpenClawConfig, channelId: string): unknown {
  const channelCfg = cfg.channels?.[channelId as keyof NonNullable<OpenClawConfig["channels"]>];
  if (!channelCfg || typeof channelCfg !== "object" || Array.isArray(channelCfg)) {
    return undefined;
  }
  const commands = (channelCfg as { commands?: unknown }).commands;
  if (!commands || typeof commands !== "object" || Array.isArray(commands)) {
    return undefined;
  }
  return (commands as Record<string, unknown>).nativeSkills;
}

async function isChannelPluginConfigured(
  cfg: OpenClawConfig,
  plugin: ChannelPlugin,
): Promise<boolean> {
  const accountIds = plugin.config.listAccountIds(cfg);
  const candidates = accountIds.length > 0 ? accountIds : [undefined];
  for (const accountId of candidates) {
    const inspected =
      plugin.config.inspectAccount?.(cfg, accountId) ??
      (await inspectReadOnlyChannelAccount({
        channelId: plugin.id,
        cfg,
        accountId,
      }));
    const inspectedRecord =
      inspected && typeof inspected === "object" && !Array.isArray(inspected)
        ? (inspected as Record<string, unknown>)
        : null;
    let resolvedAccount: unknown = inspected;
    if (!resolvedAccount) {
      try {
        resolvedAccount = await resolveChannelAccount({ plugin, cfg, accountId });
      } catch {
        resolvedAccount = null;
      }
    }
    let enabled =
      typeof inspectedRecord?.enabled === "boolean"
        ? inspectedRecord.enabled
        : resolvedAccount != null;
    if (
      typeof inspectedRecord?.enabled !== "boolean" &&
      resolvedAccount != null &&
      plugin.config.isEnabled
    ) {
      try {
        enabled = plugin.config.isEnabled(resolvedAccount, cfg);
      } catch {
        enabled = false;
      }
    }
    let configured =
      typeof inspectedRecord?.configured === "boolean"
        ? inspectedRecord.configured
        : resolvedAccount != null;
    if (
      typeof inspectedRecord?.configured !== "boolean" &&
      resolvedAccount != null &&
      plugin.config.isConfigured
    ) {
      try {
        configured = await plugin.config.isConfigured(resolvedAccount, cfg);
      } catch {
        configured = false;
      }
    }
    if (enabled && configured) {
      return true;
    }
  }
  return false;
}

function resolveEnabledExtensionPluginIds(params: {
  cfg: OpenClawConfig;
  pluginDirs: string[];
  pluginIndex: PluginRegistrySnapshot;
  manifestRegistry: PluginManifestRegistry;
  indexedExtensions: ReadonlyMap<string, PluginRegistryRecord>;
  normalizePluginId: NormalizePluginId;
}): string[] {
  const config = withContextEngineOwner(
    normalizePluginsConfigWithResolverCore(params.cfg.plugins, params.normalizePluginId),
    params.pluginIndex.plugins,
    params.normalizePluginId,
  );
  const kinds = new Map(params.manifestRegistry.plugins.map((record) => [record.id, record.kind]));
  let selectedMemoryPluginId: string | null = null;
  const enabled: string[] = [];
  for (const id of params.pluginDirs) {
    const normalizedId = normalizeOptionalLowercaseString(id);
    if (!normalizedId) {
      continue;
    }
    const plugin = params.indexedExtensions.get(id);
    // Unindexed extension directories retain the global install policy.
    const activation = resolveEffectivePluginActivationState({
      id: plugin?.pluginId ?? normalizedId,
      origin: plugin?.origin ?? "global",
      channelIds: plugin?.contributions?.channels,
      config,
      rootConfig: params.cfg,
    });
    if (!activation.enabled) {
      continue;
    }
    if (plugin) {
      const decision = resolveMemorySlotDecision({
        origin: plugin.origin,
        id: plugin.pluginId,
        kind: kinds.get(plugin.pluginId),
        slot: config.slots.memory,
        selectedId: selectedMemoryPluginId,
      });
      if (!decision.enabled) {
        continue;
      }
      if (decision.selected) {
        selectedMemoryPluginId = plugin.pluginId;
      }
    }
    enabled.push(normalizedId);
  }
  return enabled;
}

async function collectNpmInstallFindings(
  installs: Array<[string, Omit<InstallRecordBase, "source">]>,
  stateDir: string,
  directory: "extensions" | "hooks",
  env?: NodeJS.ProcessEnv,
): Promise<SecurityAuditFinding[]> {
  const unpinned = installs
    .filter(([, record]) => typeof record.spec === "string" && !isPinnedRegistrySpec(record.spec))
    .map(([id, record]) => `${id} (${record.spec})`);
  const missingIntegrity = installs
    .filter(([, record]) => typeof record.integrity !== "string" || record.integrity.trim() === "")
    .map(([id]) => id);
  const versionDrift: string[] = [];
  for (const [id, record] of installs) {
    const recordedVersion = record.resolvedVersion ?? record.version;
    if (!recordedVersion) {
      continue;
    }
    const installPath = record.installPath ?? path.join(stateDir, directory, id);
    const installedVersion = await readInstalledPackageVersion(resolveUserPath(installPath, env));
    if (!installedVersion || installedVersion === recordedVersion) {
      continue;
    }
    versionDrift.push(`${id} (recorded ${recordedVersion}, installed ${installedVersion})`);
  }
  const plugins = directory === "extensions";
  const owner = plugins ? "plugins" : "hooks";
  const findings: SecurityAuditFinding[] = [];
  const report = (entries: string[], finding: Omit<SecurityAuditFinding, "severity">) => {
    if (entries.length > 0) {
      findings.push({
        ...finding,
        severity: "warn",
        detail: `${finding.detail}:\n${entries.map((entry) => `- ${entry}`).join("\n")}`,
      });
    }
  };
  report(unpinned, {
    checkId: `${owner}.installs_unpinned_npm_specs`,
    title: plugins
      ? "Plugin index includes unpinned npm specs"
      : "Hook installs include unpinned npm specs",
    detail: `Unpinned ${plugins ? "plugin index" : "hook"} install records`,
    remediation: plugins
      ? "Pin install specs to exact versions (for example, `@scope/pkg@1.2.3`) for higher supply-chain stability."
      : "Pin hook install specs to exact versions (for example, `@scope/pkg@1.2.3`) for higher supply-chain stability.",
  });
  report(missingIntegrity, {
    checkId: `${owner}.installs_missing_integrity`,
    title: plugins
      ? "Plugin index is missing integrity metadata"
      : "Hook installs are missing integrity metadata",
    detail: `${plugins ? "Plugin index" : "Hook install"} records missing integrity`,
    remediation: `Reinstall or update ${owner} to refresh install metadata with resolved integrity hashes.`,
  });
  report(versionDrift, {
    checkId: `${owner}.installs_version_drift`,
    title: plugins
      ? "Plugin index records drift from installed package versions"
      : "Hook install records drift from installed package versions",
    detail: `Detected ${plugins ? "plugin" : "hook"} install metadata drift`,
    remediation: plugins
      ? `${formatOfflinePluginUpdateHint(["--all"], { purpose: "to refresh install metadata" })} Or reinstall the affected plugins.`
      : `Run \`openclaw ${owner} update --all\` (or reinstall affected ${owner}) to refresh install metadata.`,
  });
  return findings;
}

export async function collectPluginsTrustFindings(params: {
  cfg: OpenClawConfig;
  stateDir: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const { roots, pluginInstalls, extensionsDir, extensionCount, inventoryErrors } =
    await listInstalledPluginDirs({
      env: params.env,
      stateDir: params.stateDir,
    });
  const allow = params.cfg.plugins?.allow;
  const allowConfigured = Array.isArray(allow) && allow.length > 0;
  if (roots.size > 0) {
    const pluginIndex = loadPluginRegistrySnapshot({
      env: params.env,
      workspaceDir: params.workspaceDir,
      config: params.cfg,
      stateDir: params.stateDir,
    });
    for (const diagnostic of pluginIndex.diagnostics) {
      if (
        diagnostic.code === "configured-plugin-path-inspection-failed" ||
        diagnostic.code === "plugin-discovery-inspection-failed" ||
        diagnostic.code === "plugin-manifest-inspection-failed"
      ) {
        inventoryErrors.add(`plugin discovery (${diagnostic.errorCode ?? "inspection failed"})`);
      }
    }
    const manifestRegistry = loadPluginManifestRegistryForInstalledIndex({
      index: pluginIndex,
      env: params.env,
      workspaceDir: params.workspaceDir,
      includeDisabled: true,
    });
    const normalizePluginId = createPluginRegistryIdNormalizer(pluginIndex, { manifestRegistry });

    // A package can contribute several separately allowlisted runtime entries.
    const indexedExtensions = new Map<string, PluginRegistryRecord>();
    const runtimeRootById = new Map<string, string>();
    const idsByRoot = new Map<string, string[]>();
    for (const plugin of pluginIndex.plugins) {
      if (!plugin.rootDir || plugin.origin === "bundled") {
        continue;
      }
      const root = roots.has(plugin.rootDir)
        ? plugin.rootDir
        : await realpathOrResolve(plugin.rootDir);
      if (roots.has(root)) {
        const ids = idsByRoot.get(root) ?? [];
        indexedExtensions.set(plugin.pluginId, plugin);
        runtimeRootById.set(normalizePluginId(plugin.pluginId).toLowerCase(), root);
        ids.push(plugin.pluginId);
        idsByRoot.set(root, ids);
      }
    }
    const toolCandidates = new Set<string>();
    const copiedIds = new Set<string>();
    const copiedLabels: { id: string; label: string }[] = [];
    for (const [root, entry] of roots) {
      const runtimeIds = idsByRoot.get(root);
      // A recorded root can outlive discovery. Keep it in inventory and static scans,
      // but only infer a plugin from its directory name for legacy, unrecorded extensions.
      if (!runtimeIds && entry.recorded) {
        // An install owner is not a runtime ID, even when multiple records share the root.
        continue;
      }
      for (const id of runtimeIds ?? [entry.id]) {
        if (entry.directoryName) {
          copiedLabels.push({
            id: normalizePluginId(id).toLowerCase(),
            label: entry.directoryName.toLowerCase(),
          });
        }
        const selectedRoot = runtimeRootById.get(normalizePluginId(id).toLowerCase());
        if (selectedRoot && selectedRoot !== root) {
          continue;
        }
        toolCandidates.add(id);
        if (entry.directoryName) {
          copiedIds.add(id.toLowerCase());
        }
      }
    }

    if (allowConfigured && inventoryErrors.size === 0) {
      const installedPluginIds = new Set(Array.from(toolCandidates, (id) => id.toLowerCase()));
      const indexedPluginIds = new Set(
        pluginIndex.plugins.map((plugin) => plugin.pluginId.toLowerCase()),
      );
      const phantomEntries = allow.filter((entry) => {
        if (typeof entry !== "string" || entry === "group:plugins") {
          return false;
        }
        const lower = entry.toLowerCase();
        if (installedPluginIds.has(lower) || indexedPluginIds.has(lower)) {
          return false;
        }
        const canonicalId = normalizeOptionalLowercaseString(normalizePluginId(entry)) ?? "";
        return !canonicalId || !indexedPluginIds.has(canonicalId);
      });
      if (phantomEntries.length > 0) {
        findings.push({
          checkId: "plugins.allow_phantom_entries",
          severity: "warn",
          title: "plugins.allow contains entries with no matching installed plugin",
          detail:
            `The following plugins.allow entries do not correspond to any installed plugin: ${phantomEntries.join(", ")}.\n` +
            "Phantom entries could be exploited by registering a new plugin with an allowlisted ID.",
          remediation:
            "Remove unused entries from plugins.allow, or verify the expected plugins are installed.",
        });
      }
    }

    if (!allowConfigured) {
      const channelPlugins = await listReadOnlyChannelPluginsForConfigAsync(params.cfg, {
        env: params.env,
        workspaceDir: params.workspaceDir,
        stateDir: params.stateDir,
      });
      const skillCommandsLikelyExposed = (
        await Promise.all(
          channelPlugins.map(async (plugin) => {
            if (
              plugin.capabilities.nativeCommands !== true &&
              plugin.commands?.nativeSkillsAutoEnabled !== true
            ) {
              return false;
            }
            if (!(await isChannelPluginConfigured(params.cfg, plugin))) {
              return false;
            }
            return resolveNativeSkillsEnabled({
              providerId: plugin.id,
              providerSetting: readChannelCommandSetting(params.cfg, plugin.id) as
                | "auto"
                | boolean
                | undefined,
              globalSetting: params.cfg.commands?.nativeSkills,
              stateDir: params.stateDir,
              autoDefault: plugin.commands?.nativeSkillsAutoEnabled === true,
            });
          }),
        )
      ).some(Boolean);

      // Keep existing directory-scoped suppressions separate from newly covered roots.
      const addWarning = (checkId: string, count: number, location: string) => {
        if (!count) {
          return;
        }
        findings.push({
          checkId,
          severity: skillCommandsLikelyExposed ? "critical" : "warn",
          title: "Extensions exist but plugins.allow is not set",
          detail:
            `Found ${count} extension(s) ${location}. Without plugins.allow, any discovered plugin id may load (depending on config and plugin behavior).` +
            (skillCommandsLikelyExposed
              ? "\nNative skill commands are enabled on at least one configured chat surface; treat unpinned/unallowlisted extensions as high risk."
              : ""),
          remediation:
            "Set plugins.allow to an explicit list of plugin ids you trust. A non-empty plugins.allow also restricts bundled plugins; run 'openclaw plugins list --enabled --verbose' first and include the bundled plugin ids you want to keep enabled.",
        });
      };
      addWarning("plugins.extensions_no_allowlist", extensionCount, `under ${extensionsDir}`);
      addWarning(
        "plugins.recorded_no_allowlist",
        roots.size - extensionCount,
        "in recorded install locations outside the extensions directory",
      );
    }

    const enabledExtensionPluginIds = resolveEnabledExtensionPluginIds({
      cfg: params.cfg,
      pluginDirs: [...toolCandidates],
      pluginIndex,
      manifestRegistry,
      indexedExtensions,
      normalizePluginId,
    });
    if (enabledExtensionPluginIds.length > 0) {
      const [
        { resolveConfiguredToolPolicies },
        { resolveSandboxConfigForAgent },
        { isToolAllowedByPolicies },
        { buildPluginToolGroups, expandPolicyWithPluginGroups },
      ] = await Promise.all([
        import("../agents/agent-tools.policy.js"),
        import("../agents/sandbox/config.js"),
        import("../agents/tool-policy-match.js"),
        import("../agents/tool-policy.js"),
      ]);
      const declaredTools = new Map(
        pluginIndex.plugins.map((plugin) => [
          normalizePluginId(plugin.pluginId).toLowerCase(),
          plugin.contributions?.contracts.tools,
        ]),
      );
      const pluginGroups = buildPluginToolGroups({
        tools: enabledExtensionPluginIds.flatMap((id) => {
          const pluginId = normalizePluginId(id).toLowerCase();
          return (declaredTools.get(pluginId) ?? [`__openclaw_plugin_probe_${pluginId}__`]).map(
            (name) => ({ name, pluginId }),
          );
        }),
        toolMeta: (tool) => ({ pluginId: tool.pluginId }),
      });
      const contexts: Array<{
        label: string;
        agentId?: string;
        tools?: AgentToolsConfig;
      }> = [{ label: "default" }];
      for (const entry of listAgentEntries(params.cfg)) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
          continue;
        }
        contexts.push({
          label: `agents.entries.${entry.id}`,
          agentId: entry.id,
          tools: entry.tools,
        });
      }

      const policiesByContext = contexts.map((context) => {
        const sandboxMode = resolveSandboxConfigForAgent(params.cfg, context.agentId).mode;
        const policies = resolveConfiguredToolPolicies({
          cfg: params.cfg,
          agentTools: context.tools,
          sandboxMode,
          agentId: context.agentId,
        }).map((policy) => expandPolicyWithPluginGroups(policy, pluginGroups));
        return { label: context.label, policies };
      });

      const enabledIds = new Set(
        enabledExtensionPluginIds.map((id) => normalizePluginId(id).toLowerCase()),
      );
      const aggregate = copiedLabels.filter(({ id }) => enabledIds.has(id));
      const reachableContexts = (ids: string[]) => {
        const tools = ids.flatMap((id) => pluginGroups.byPlugin.get(id) ?? []);
        return policiesByContext
          .filter(({ policies }) => tools.some((tool) => isToolAllowedByPolicies(tool, policies)))
          .map(({ label }) => label);
      };
      for (const copied of [true, false]) {
        const ids = enabledExtensionPluginIds.filter((id) => copiedIds.has(id) === copied);
        const selectedContexts = reachableContexts(
          ids.map((id) => normalizePluginId(id).toLowerCase()),
        );
        if (!selectedContexts.length) {
          continue;
        }
        const labels = new Set(copied ? aggregate.map(({ label }) => label) : ids);
        const permissiveContexts = copied
          ? reachableContexts(aggregate.map(({ id }) => id))
          : selectedContexts;
        findings.push({
          checkId: copied
            ? "plugins.tools_reachable_permissive_policy"
            : "plugins.recorded_tools_reachable_permissive_policy",
          severity: "warn",
          title: "Extension plugin tools may be reachable under permissive tool policy",
          detail:
            `Enabled extension plugins: ${[...labels].join(", ")}.\n` +
            `Permissive tool policy contexts:\n${permissiveContexts.map((entry) => `- ${entry}`).join("\n")}`,
          remediation:
            "Use restrictive profiles (`minimal`/`coding`) or explicit tool allowlists that exclude plugin tools for agents handling untrusted input.",
        });
      }
    }
  }

  if (allowConfigured && inventoryErrors.size > 0) {
    findings.push({
      checkId: "plugins.allow_inventory_incomplete",
      severity: "warn",
      title: "Plugin allowlist check is incomplete",
      detail: `Could not verify plugins.allow against installed plugins. Could not read: ${[...inventoryErrors].join(", ")}.`,
      remediation:
        "Check directory permissions and recorded install paths, then rerun openclaw security audit.",
    });
  }

  const npmPluginInstalls = Object.entries(pluginInstalls).filter(
    ([, record]) => record?.source === "npm",
  );
  findings.push(
    ...(await collectNpmInstallFindings(
      npmPluginInstalls,
      params.stateDir,
      "extensions",
      params.env,
    )),
  );

  const hookInstalls = readHookInstalls({
    env: { ...(params.env ?? process.env), OPENCLAW_STATE_DIR: params.stateDir },
  });
  const npmHookInstalls = Object.entries(hookInstalls).filter(
    ([, record]) => record?.source === "npm",
  );
  findings.push(
    ...(await collectNpmInstallFindings(npmHookInstalls, params.stateDir, "hooks", params.env)),
  );

  return findings;
}
