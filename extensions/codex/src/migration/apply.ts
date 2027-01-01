import path from "node:path";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  applyMigrationManualItem,
  markMigrationItemConflict,
  markMigrationItemError,
  markMigrationItemSkipped,
  MIGRATION_REASON_TARGET_EXISTS,
  resolveMigrationConfigRuntime,
  summarizeMigrationItems,
  writeMigrationConfigPath,
} from "openclaw/plugin-sdk/migration";
import {
  archiveMigrationItem,
  copyMemoryMigrationFileItem,
  copyMigrationFileItem,
  resolvePlannedMigrationTargets,
  withCachedMigrationConfigRuntime,
  writeMigrationReport,
} from "openclaw/plugin-sdk/migration-runtime";
import { parseStrictNonNegativeInteger } from "openclaw/plugin-sdk/number-runtime";
import type {
  MigrationApplyResult,
  MigrationItem,
  MigrationPlan,
  MigrationProviderContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import { uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { defaultCodexAppInventoryCache } from "../app-server/app-inventory-cache.js";
import { resolveCodexAppServerAuthAccountCacheKey } from "../app-server/auth-bridge.js";
import { resolveCodexAppServerFallbackApiKeyCacheKey } from "../app-server/auth-cache-key.js";
import { resolveCodexAppServerAuthProfileIdForAgent } from "../app-server/auth-profile.js";
import {
  CODEX_PLUGINS_MARKETPLACE_NAME,
  readCodexPluginConfig,
  resolveCodexAppServerRuntimeOptions,
  type ResolvedCodexPluginPolicy,
} from "../app-server/config.js";
import {
  ensureCodexPluginActivation,
  type CodexPluginActivationResult,
} from "../app-server/plugin-activation.js";
import { buildCodexPluginAppCacheKey } from "../app-server/plugin-app-cache-key.js";
import { isOpenAiCuratedMarketplaceName } from "../app-server/plugin-inventory.js";
import type { v2 } from "../app-server/protocol.js";
import { requestCodexAppServerJson } from "../app-server/request.js";
import {
  clearSharedCodexAppServerClientIfCurrentAndWait,
  getLeasedSharedCodexAppServerClient,
  releaseLeasedSharedCodexAppServerClient,
} from "../app-server/shared-client.js";
import {
  createCodexAuthItemApplier,
  resolveCodexConfigPatchMode,
  type CodexAuthSource,
} from "./auth.js";
import {
  buildCodexMigrationPlan,
  buildCodexPluginsConfigValue,
  CODEX_PLUGIN_CONFIG_ITEM_ID,
  CODEX_PLUGIN_CONFIG_PATH,
  hasCodexPluginConfigConflict,
  readCodexPluginMigrationConfigEntry,
  type CodexPluginMigrationConfigEntry,
} from "./plan.js";

const CODEX_PLUGIN_AUTH_REQUIRED_REASON = "auth_required";
const CODEX_PLUGIN_NOT_SELECTED_REASON = "not selected for migration";
const CODEX_PLUGIN_LOAD_WARNING =
  "Some Codex plugins could not be migrated. Run `openclaw migrate codex` after onboarding.";
const TARGET_CODEX_MARKETPLACE_DISCOVERY_POLL_MS = 250;
const TARGET_CODEX_MARKETPLACE_DISCOVERY_TIMEOUT_MS = 30_000;
const TARGET_CODEX_MARKETPLACE_DISCOVERY_TIMEOUT_ENV =
  "OPENCLAW_CODEX_MIGRATION_PLUGIN_LIST_TIMEOUT_MS";
const PLUGIN_ACTIVATION_REPORT_STATE = {
  already_active: { installed: true, enabled: true },
  installed: { installed: true, enabled: true },
  auth_required: { installed: true, enabled: false },
  refresh_failed: { installed: true, enabled: false },
  disabled: { installed: false, enabled: false },
  install_failed: { installed: false, enabled: false },
  marketplace_missing: { installed: false, enabled: false },
  plugin_missing: { installed: false, enabled: false },
} satisfies Record<CodexPluginActivationResult["reason"], { installed: boolean; enabled: boolean }>;

type CodexMigrationTargetAppServerPreparation = {
  dispose: () => Promise<void>;
};

class CodexPluginConfigConflictError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "CodexPluginConfigConflictError";
  }
}

export function prepareTargetCodexAppServer(
  ctx: MigrationProviderContext,
): CodexMigrationTargetAppServerPreparation {
  const appServer = resolveTargetCodexAppServer(ctx);
  const targets = resolvePlannedMigrationTargets(ctx);
  const ready = getLeasedSharedCodexAppServerClient({
    startOptions: appServer.start,
    timeoutMs: resolveTimeoutMs("plugin.codex.migration.target-request", 60_000, ctx.config),
    agentDir: targets.agentDir,
    config: ctx.config,
  }).catch(() => undefined);
  return {
    async dispose() {
      const warmedClient = await ready;
      if (warmedClient) {
        releaseLeasedSharedCodexAppServerClient(warmedClient);
      }
      await clearSharedCodexAppServerClientIfCurrentAndWait(warmedClient, {
        exitTimeoutMs: resolveTimeoutMs("plugin.codex.migration.target-exit", 2_000, ctx.config),
        forceKillDelayMs: resolveTimeoutMs(
          "plugin.codex.migration.target-termination-grace",
          250,
          ctx.config,
        ),
      });
    },
  };
}

export async function applyCodexMigrationPlan(params: {
  ctx: MigrationProviderContext;
  plan?: MigrationPlan;
  runtime?: MigrationProviderContext["runtime"];
}): Promise<MigrationApplyResult> {
  const plan = params.plan ?? (await buildCodexMigrationPlan(params.ctx));
  const reportDir = params.ctx.reportDir ?? path.join(params.ctx.stateDir, "migration", "codex");
  const items: MigrationItem[] = [];
  const targets = resolvePlannedMigrationTargets(params.ctx);
  const codexHome =
    typeof plan.metadata?.codexHome === "string" && plan.metadata.codexHome.trim()
      ? plan.metadata.codexHome
      : plan.source;
  const authSource: CodexAuthSource = {
    codexHome,
    modelsCachePath: path.join(codexHome, "models_cache.json"),
  };
  const runtime = withCachedMigrationConfigRuntime(
    params.ctx.runtime ?? params.runtime,
    params.ctx.config,
  );
  const applyCtx = { ...params.ctx, runtime };
  const applyAuthItem = createCodexAuthItemApplier({
    ctx: applyCtx,
    source: authSource,
    targets,
    items: plan.items,
  });
  for (const item of plan.items) {
    if (item.status !== "planned") {
      items.push(item);
      continue;
    }
    if (item.id === CODEX_PLUGIN_CONFIG_ITEM_ID) {
      items.push(await applyCodexPluginConfigItem(applyCtx, item, items));
    } else if (item.kind === "auth") {
      items.push(...(await applyAuthItem(item)));
    } else if (item.kind === "plugin" && item.action === "install") {
      items.push(await applyCodexPluginInstallItem(applyCtx, item));
    } else if (item.kind === "manual") {
      items.push(applyMigrationManualItem(item));
    } else if (item.action === "archive") {
      items.push(await archiveMigrationItem(item, reportDir));
    } else if (item.kind === "memory") {
      items.push(
        await copyMemoryMigrationFileItem(item, reportDir, {
          workspaceDir: targets.workspaceDir,
          overwrite: params.ctx.overwrite,
        }),
      );
    } else {
      items.push(await copyMigrationFileItem(item, reportDir, { overwrite: params.ctx.overwrite }));
    }
  }
  const result: MigrationApplyResult = {
    ...plan,
    items,
    summary: summarizeMigrationItems(items),
    backupPath: params.ctx.backupPath,
    reportDir,
  };
  if (items.some(isCodexPluginLoadWarningItem)) {
    result.warnings = uniqueStrings([...(result.warnings ?? []), CODEX_PLUGIN_LOAD_WARNING]);
    result.nextSteps = uniqueStrings([CODEX_PLUGIN_LOAD_WARNING, ...(result.nextSteps ?? [])]);
  }
  await writeMigrationReport(result, { title: "Codex Migration Report" });
  return result;
}

async function applyCodexPluginInstallItem(
  ctx: MigrationProviderContext,
  item: MigrationItem,
): Promise<MigrationItem> {
  const policy = readCodexPluginPolicy(item);
  if (!policy) {
    return {
      ...markMigrationItemError(item, "invalid Codex plugin migration item"),
      details: { ...item.details, code: "invalid_plugin_item" },
    };
  }
  try {
    const appCacheKey = await buildTargetCodexPluginAppCacheKey(ctx);
    const appServer = resolveTargetCodexAppServer(ctx);
    const result = await ensureCodexPluginActivation({
      identity: policy,
      installEvenIfActive: true,
      request: async (method, requestParams) =>
        await requestTargetCodexAppServerJson({
          method,
          requestParams,
          startOptions: appServer.start,
          agentDir: resolvePlannedMigrationTargets(ctx).agentDir,
          config: ctx.config,
        }),
      appCache: defaultCodexAppInventoryCache,
      appCacheKey,
    });
    const applied: MigrationItem = {
      ...item,
      status: result.ok ? "migrated" : "error",
      details: {
        ...item.details,
        code: result.reason,
        activationReason: result.reason,
        ...PLUGIN_ACTIVATION_REPORT_STATE[result.reason],
        installAttempted: result.installAttempted,
        diagnostics: result.diagnostics.map((diagnostic) => diagnostic.message),
      },
    };
    if (result.ok) {
      if (result.reason === "already_active") {
        applied.reason = "already active";
      }
      return applied;
    }
    applied.reason = result.reason;
    if (result.reason === CODEX_PLUGIN_AUTH_REQUIRED_REASON) {
      applied.status = "skipped";
      applied.details = {
        ...applied.details,
        appsNeedingAuth: (result.installResponse?.appsNeedingAuth ?? []).map(({ id, name }) => ({
          id,
          name,
          needsAuth: true,
        })),
      };
    } else if (result.reason === "plugin_missing" || result.reason === "marketplace_missing") {
      applied.status = "warning";
      applied.message = `Codex plugin "${policy.pluginName}" could not be migrated automatically`;
      applied.details = { ...applied.details, warningReason: CODEX_PLUGIN_LOAD_WARNING };
    }
    return applied;
  } catch (error) {
    if (coerceErrorMessage(error).includes("codex app-server plugin/list timed out")) {
      return {
        ...item,
        status: "warning",
        reason: "plugin_inventory_unavailable",
        message: `Codex plugin "${policy.pluginName}" could not be migrated automatically`,
        details: {
          ...item.details,
          code: "plugin_inventory_unavailable",
          warningReason: CODEX_PLUGIN_LOAD_WARNING,
          diagnostic: coerceErrorMessage(error),
        },
      };
    }
    return {
      ...item,
      status: "error",
      reason: coerceErrorMessage(error),
      details: {
        ...item.details,
        code: "plugin_install_failed",
      },
    };
  }
}

function resolveTargetCodexAppServer(ctx: MigrationProviderContext) {
  return resolveCodexAppServerRuntimeOptions({
    pluginConfig: readCodexPluginConfig(ctx.config.plugins?.entries?.codex?.config),
  });
}

async function requestTargetCodexAppServerJson(params: {
  method: string;
  requestParams?: unknown;
  startOptions: ReturnType<typeof resolveTargetCodexAppServer>["start"];
  agentDir: string;
  config: MigrationProviderContext["config"];
}): Promise<unknown> {
  const options = {
    ...params,
    timeoutMs: resolveTimeoutMs("plugin.codex.migration.target-request", 60_000, params.config),
    isolated: false,
  };
  if (params.method !== "plugin/list") {
    return await requestCodexAppServerJson(options);
  }

  const deadline = performance.now() + options.timeoutMs;
  const discoveryTimeoutMs = targetCodexMarketplaceDiscoveryTimeoutMs(params.config);
  const discoveryDeadline = Math.min(deadline, performance.now() + discoveryTimeoutMs);
  let lastResponse: v2.PluginListResponse;
  do {
    const remainingMs = Math.max(1, discoveryDeadline - performance.now());
    lastResponse = await requestCodexAppServerJson<v2.PluginListResponse>({
      ...options,
      timeoutMs: remainingMs,
    });
    if (
      lastResponse.marketplaces.some((marketplace) =>
        isOpenAiCuratedMarketplaceName(marketplace.name),
      )
    ) {
      return lastResponse;
    }
    if (performance.now() >= discoveryDeadline) {
      return lastResponse;
    }
    const waitMs = Math.min(
      TARGET_CODEX_MARKETPLACE_DISCOVERY_POLL_MS,
      discoveryDeadline - performance.now(),
    );
    await sleep(waitMs);
  } while (performance.now() < discoveryDeadline);

  return lastResponse;
}

function targetCodexMarketplaceDiscoveryTimeoutMs(
  config: MigrationProviderContext["config"],
): number {
  const configured = parseStrictNonNegativeInteger(
    process.env[TARGET_CODEX_MARKETPLACE_DISCOVERY_TIMEOUT_ENV],
  );
  return (
    configured ??
    resolveTimeoutMs(
      "plugin.codex.migration.marketplace-discovery",
      TARGET_CODEX_MARKETPLACE_DISCOVERY_TIMEOUT_MS,
      config,
    )
  );
}

function isCodexPluginLoadWarningItem(item: MigrationItem): boolean {
  return (
    item.kind === "plugin" &&
    item.action === "install" &&
    item.status === "warning" &&
    item.details?.warningReason === CODEX_PLUGIN_LOAD_WARNING
  );
}

async function buildTargetCodexPluginAppCacheKey(ctx: MigrationProviderContext): Promise<string> {
  const targets = resolvePlannedMigrationTargets(ctx);
  const appServer = resolveTargetCodexAppServer(ctx);
  const authProfileId = await resolveCodexAppServerAuthProfileIdForAgent({
    agentDir: targets.agentDir,
    config: ctx.config,
  });
  const accountId = await resolveCodexAppServerAuthAccountCacheKey({
    authProfileId,
    agentDir: targets.agentDir,
    config: ctx.config,
  });
  const envApiKeyFingerprint = authProfileId
    ? undefined
    : resolveCodexAppServerFallbackApiKeyCacheKey({
        startOptions: appServer.start,
      });
  return buildCodexPluginAppCacheKey({
    appServer,
    agentDir: targets.agentDir,
    authProfileId,
    accountId,
    envApiKeyFingerprint,
  });
}

async function applyCodexPluginConfigItem(
  ctx: MigrationProviderContext,
  item: MigrationItem,
  appliedItems: readonly MigrationItem[],
): Promise<MigrationItem> {
  const hasIncompletePlugin = appliedItems.some(
    (candidate) =>
      candidate.kind === "plugin" &&
      candidate.action === "install" &&
      readCodexPluginMigrationConfigEntry(candidate, true) !== undefined &&
      !isCodexPluginConfigTerminal(candidate),
  );
  if (hasIncompletePlugin) {
    return {
      ...item,
      status: "warning",
      reason: "selected Codex plugin activation is incomplete",
    };
  }
  const entries = appliedItems
    .map(readAppliedPluginConfigEntry)
    .filter((entry): entry is CodexPluginMigrationConfigEntry => entry !== undefined);
  if (entries.length === 0) {
    return {
      ...markMigrationItemSkipped(item, "no selected Codex plugins"),
      deferredCompletion: true,
    };
  }
  const returnPatch = resolveCodexConfigPatchMode(ctx) === "return";
  const configApi = resolveMigrationConfigRuntime(ctx);
  const currentConfig = returnPatch
    ? ctx.config
    : (configApi?.current?.() as MigrationProviderContext["config"] | undefined);
  if (!currentConfig) {
    return markMigrationItemError(item, "config runtime unavailable");
  }
  const value = buildCodexPluginsConfigValue(entries, currentConfig);
  if (!ctx.overwrite && hasCodexPluginConfigConflict(currentConfig, value)) {
    return markMigrationItemConflict(item, MIGRATION_REASON_TARGET_EXISTS);
  }
  const migratedItem: MigrationItem = {
    ...item,
    status: "migrated",
    details: {
      ...item.details,
      path: [...CODEX_PLUGIN_CONFIG_PATH],
      value,
    },
  };
  if (returnPatch) {
    return migratedItem;
  }
  if (!configApi?.mutateConfigFile) {
    return markMigrationItemError(item, "config runtime unavailable");
  }
  try {
    await configApi.mutateConfigFile({
      base: "runtime",
      afterWrite: { mode: "auto" },
      mutate(draft) {
        if (!ctx.overwrite && hasCodexPluginConfigConflict(draft, value)) {
          throw new CodexPluginConfigConflictError(MIGRATION_REASON_TARGET_EXISTS);
        }
        writeMigrationConfigPath(draft as Record<string, unknown>, CODEX_PLUGIN_CONFIG_PATH, value);
      },
    });
    return migratedItem;
  } catch (error) {
    if (error instanceof CodexPluginConfigConflictError) {
      return markMigrationItemConflict(item, error.reason);
    }
    return markMigrationItemError(item, coerceErrorMessage(error));
  }
}

function isCodexPluginConfigTerminal(item: MigrationItem): boolean {
  return (
    item.status === "migrated" ||
    (item.status === "skipped" &&
      (item.deferredCompletion === true ||
        item.reason === CODEX_PLUGIN_NOT_SELECTED_REASON ||
        item.reason === CODEX_PLUGIN_AUTH_REQUIRED_REASON))
  );
}

function readAppliedPluginConfigEntry(
  item: MigrationItem,
): CodexPluginMigrationConfigEntry | undefined {
  if (item.status === "migrated" || item.deferredCompletion === true) {
    return readCodexPluginMigrationConfigEntry(item, true);
  }
  if (item.status === "skipped" && item.reason === CODEX_PLUGIN_AUTH_REQUIRED_REASON) {
    return readCodexPluginMigrationConfigEntry(item, false);
  }
  return undefined;
}

function readCodexPluginPolicy(item: MigrationItem): ResolvedCodexPluginPolicy | undefined {
  const entry = readCodexPluginMigrationConfigEntry(item, true);
  if (!entry) {
    return undefined;
  }
  return {
    configKey: entry.configKey,
    marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
    pluginName: entry.pluginName,
    enabled: true,
    allowDestructiveActions: true,
    destructiveApprovalMode: "allow",
  };
}
