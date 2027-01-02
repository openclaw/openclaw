import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { parsePluginInstallRecordMap } from "../config/plugin-install-record-map.js";
import { safeParseWithSchema } from "../utils/zod-parse.js";
import { recordInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import {
  getPersistedInstalledPluginIndexCacheEntry,
  preparePersistedInstalledPluginIndexCacheEntry,
} from "./installed-plugin-index-record-state.js";
import type { InstalledPluginIndexStoreOptions } from "./installed-plugin-index-store-path.js";
import { resolveInstalledPluginIndexStateDatabaseOptions } from "./installed-plugin-index-store-path.js";
import {
  INSTALLED_PLUGIN_INDEX_VERSION,
  INSTALLED_PLUGIN_INDEX_MIGRATION_VERSION,
  type InstalledPluginIndex,
} from "./installed-plugin-index.js";
import type { PersistedInstalledPluginIndexCacheEntry } from "./plugin-cache-management.js";
import {
  resolvePluginInstallStateRoot,
  resolveStateInstalledPluginIndex,
} from "./plugin-install-state-root.js";
import { readPluginMetadataStateRow } from "./plugin-metadata-state-worker.js";
import { SourceAdmissionReceiptSchema } from "./plugin-source-admission.types.js";

export {
  resolveInstalledPluginIndexStorePath,
  type InstalledPluginIndexStoreOptions,
} from "./installed-plugin-index-store-path.js";

const StringArraySchema = z.array(z.string());

const InstalledPluginIndexStartupSchema = z.object({
  sidecar: z.boolean(),
  memory: z.boolean(),
  agentHarnesses: StringArraySchema,
  configPaths: StringArraySchema.optional(),
});

const InstalledPluginIndexContributionSchema = z.object({
  channels: StringArraySchema,
  channelConfigs: StringArraySchema,
  providers: StringArraySchema,
  modelCatalogProviders: StringArraySchema,
  modelSupportPrefixes: StringArraySchema,
  modelSupportPatterns: StringArraySchema,
  autoEnableProviderIds: StringArraySchema,
  commandAliases: StringArraySchema,
  contracts: z.record(z.string(), StringArraySchema),
});

const InstalledPluginFileSignatureSchema = z.object({
  size: z.number(),
  mtimeMs: z.number(),
  ctimeMs: z.number().optional(),
});

const InstalledPluginIndexRecordSchema = z.object({
  pluginId: z.string(),
  installOwner: z.string().optional(),
  installOwnerAmbiguous: z.literal(true).optional(),
  packageName: z.string().optional(),
  packageVersion: z.string().optional(),
  installRecordHash: z.string().optional(),
  sourceAdmissions: z.record(z.string(), SourceAdmissionReceiptSchema).optional().catch(undefined),
  sourceSnapshot: z.unknown().optional(),
  sourceSnapshotWarning: z.object({ artifactPath: z.string(), message: z.string() }).optional(),
  packageInstall: z.unknown().optional(),
  packageChannel: z.unknown().optional(),
  packageBuild: z
    .object({
      bundledDist: z.boolean().optional(),
    })
    .optional(),
  contextEngineIds: StringArraySchema.optional(),
  manifestPath: z.string(),
  manifestHash: z.string(),
  doctorContractHash: z.string().optional(),
  doctorContractFile: InstalledPluginFileSignatureSchema.optional(),
  manifestFile: InstalledPluginFileSignatureSchema.optional(),
  format: z.string().optional(),
  bundleFormat: z.string().optional(),
  source: z.string().optional(),
  setupSource: z.string().optional(),
  packageJson: z
    .object({
      path: z.string(),
      hash: z.string(),
      fileSignature: InstalledPluginFileSignatureSchema.optional(),
    })
    .optional(),
  rootDir: z.string(),
  origin: z.string(),
  enabled: z.boolean(),
  enabledByDefault: z.boolean().optional(),
  enabledByDefaultOnPlatforms: StringArraySchema.optional(),
  syntheticAuthRefs: StringArraySchema.optional(),
  startup: InstalledPluginIndexStartupSchema,
  contributions: InstalledPluginIndexContributionSchema.optional(),
  compat: z.array(z.string()),
});

const PluginDiagnosticSchema = z.object({
  level: z.union([z.literal("warn"), z.literal("error")]),
  message: z.string(),
  pluginId: z.string().optional(),
  source: z.string().optional(),
  code: z.string().optional(),
  configDisposition: z.literal("preserve").optional(),
  errorCode: z.string().optional(),
  fixHint: z.string().optional(),
});

const InstalledPluginIndexSchema = z.object({
  version: z.literal(INSTALLED_PLUGIN_INDEX_VERSION),
  warning: z.string().optional(),
  hostContractVersion: z.string(),
  compatRegistryVersion: z.string(),
  migrationVersion: z.literal(INSTALLED_PLUGIN_INDEX_MIGRATION_VERSION),
  policyHash: z.string(),
  generatedAtMs: z.number(),
  workspaceDir: z.string().optional(),
  refreshReason: z.string().optional(),
  installRecords: z.unknown().optional(),
  retiredSourceSnapshots: z.array(z.unknown()).optional(),
  plugins: z.array(InstalledPluginIndexRecordSchema),
  diagnostics: z.array(PluginDiagnosticSchema),
});

export function parseInstalledPluginIndex(value: unknown): InstalledPluginIndex | null {
  const parsed = safeParseWithSchema(InstalledPluginIndexSchema, value) as
    | (Omit<InstalledPluginIndex, "installRecords" | "plugins"> & {
        installRecords?: unknown;
        plugins: Array<
          InstalledPluginIndex["plugins"][number] & {
            installOwner?: string;
            installOwnerAmbiguous?: true;
          }
        >;
      })
    | null;
  if (!parsed) {
    return null;
  }
  const installRecords = parsePluginInstallRecordMap(parsed.installRecords);
  if (!installRecords) {
    return null;
  }
  for (const diagnostic of parsed.diagnostics) {
    if (diagnostic.level === "warn" && diagnostic.code === "explicit-config-plugin-selection") {
      diagnostic.level = "info";
    }
  }
  return {
    version: parsed.version,
    ...(parsed.warning ? { warning: parsed.warning } : {}),
    hostContractVersion: parsed.hostContractVersion,
    compatRegistryVersion: parsed.compatRegistryVersion,
    migrationVersion: parsed.migrationVersion,
    policyHash: parsed.policyHash,
    generatedAtMs: parsed.generatedAtMs,
    ...(parsed.workspaceDir !== undefined ? { workspaceDir: parsed.workspaceDir } : {}),
    ...(parsed.refreshReason ? { refreshReason: parsed.refreshReason } : {}),
    installRecords,
    ...(parsed.retiredSourceSnapshots
      ? { retiredSourceSnapshots: parsed.retiredSourceSnapshots }
      : {}),
    plugins: parsed.plugins.map(({ installOwner, installOwnerAmbiguous, ...plugin }) =>
      recordInstalledPluginIndexInstallOwner(plugin, installOwner, installOwnerAmbiguous === true),
    ),
    diagnostics: parsed.diagnostics,
  };
}

/** Parses a row read outside the plugin cache into the index this state directory uses. */
export function parseStateInstalledPluginIndex(
  valueJson: string,
  options: InstalledPluginIndexStoreOptions,
): InstalledPluginIndex | null {
  const index = parseInstalledPluginIndex(asRecord(safeParseJson(valueJson))?.index);
  return index && resolveStateInstalledPluginIndex(index, resolvePluginInstallStateRoot(options));
}

export async function readPersistedInstalledPluginIndex(
  options: InstalledPluginIndexStoreOptions = {},
): Promise<InstalledPluginIndex | null> {
  const prepared = await preparePersistedInstalledPluginIndexCacheEntry(options);
  prepared.assertCurrent();
  return parseCachedInstalledPluginIndex(prepared.entry);
}

/** Reads past the plugin cache and keeps the paths as recorded. */
export async function readCurrentInstalledPluginIndex(
  options: InstalledPluginIndexStoreOptions & { requireValidIfPresent?: boolean } = {},
): Promise<InstalledPluginIndex | null> {
  const row = await readPluginMetadataStateRow(
    "installed-index",
    resolveInstalledPluginIndexStateDatabaseOptions(options),
    options.artifactPreservingReadOnly,
  );
  const value = row ? safeParseJson(row.value_json) : undefined;
  const index =
    value && typeof value === "object" && "index" in value
      ? parseInstalledPluginIndex(value.index)
      : null;
  if (row && !index && options.requireValidIfPresent) {
    throw new Error("Installed plugin index is invalid; source snapshots remain retained.");
  }
  return index;
}

export function readPersistedInstalledPluginIndexSync(
  options: InstalledPluginIndexStoreOptions = {},
): InstalledPluginIndex | null {
  return parseCachedInstalledPluginIndex(getPersistedInstalledPluginIndexCacheEntry(options));
}

function parseCachedInstalledPluginIndex(
  entry: PersistedInstalledPluginIndexCacheEntry,
): InstalledPluginIndex | null {
  if (entry.index === undefined) {
    const value = entry.state.status === "present" ? entry.state.value : undefined;
    entry.index =
      value &&
      typeof value === "object" &&
      "revision" in value &&
      typeof value.revision === "number"
        ? parseInstalledPluginIndex("index" in value ? value.index : undefined)
        : null;
    if (entry.index && entry.stateRoot) {
      entry.index = resolveStateInstalledPluginIndex(entry.index, entry.stateRoot);
    }
  }
  return entry.index;
}
