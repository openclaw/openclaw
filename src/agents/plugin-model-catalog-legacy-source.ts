import { readFileSync, readdirSync, type Dirent } from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { isGeneratedPluginModelCatalog } from "./plugin-model-catalog-repair.js";

export type PluginModelCatalogMigrationIssue = {
  kind:
    | "inspection-failed"
    | "source-disappeared"
    | "conflicting-sources"
    | "superseded-source"
    | "claim-uncommitted"
    | "import-failed"
    | "cleanup-failed"
    | "source-changed";
  pathname: string;
  message: string;
};

export function recordCatalogMigrationIssue(
  warnings: string[],
  issues: PluginModelCatalogMigrationIssue[],
  kind: PluginModelCatalogMigrationIssue["kind"],
  pathname: string,
  message: string,
) {
  warnings.push(message);
  issues.push({ kind, pathname, message });
}

export function readLegacyPluginModelCatalog(pathname: string): string | null {
  try {
    return decodeUtf8Input(readFileSync(pathname), `Legacy provider catalog ${pathname}`);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

// The in-memory planning key retains the established owner encoding; generated
// payloads themselves are persisted only in the agent SQLite cache.
export const PLUGIN_MODEL_CATALOG_FILE = "catalog.json";

/** Recognizes canonical catalogs and recoverable atomic migration claims. */
function isPluginModelCatalogMigrationFile(filename: string): boolean {
  return (
    filename === PLUGIN_MODEL_CATALOG_FILE ||
    filename.startsWith(`${PLUGIN_MODEL_CATALOG_FILE}.doctor-importing-`)
  );
}

/** Encodes the profile-relative path for a plugin-owned generated model catalog. */
export function encodePluginModelCatalogRelativePath(pluginId: string): string {
  return `plugins/${encodeURIComponent(pluginId)}/${PLUGIN_MODEL_CATALOG_FILE}`;
}

/** Decodes the plugin id from a canonical generated catalog path. */
export function decodePluginModelCatalogRelativePathPluginId(
  relativePath: string,
): string | undefined {
  const parts = relativePath.split(/[\\/]/);
  const encodedPluginId = parts[1];
  if (
    path.isAbsolute(relativePath) ||
    parts.length !== 3 ||
    parts[0] !== "plugins" ||
    !encodedPluginId ||
    encodedPluginId === "." ||
    encodedPluginId === ".." ||
    parts[2] !== PLUGIN_MODEL_CATALOG_FILE
  ) {
    return undefined;
  }
  try {
    return decodeURIComponent(encodedPluginId);
  } catch {
    return undefined;
  }
}

export function legacyPluginDirectoryNames(entries: readonly Dirent[]): string[] {
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

export function inspectLegacyPluginModelCatalogs(
  agentDir: string,
  directories?: readonly string[],
): {
  catalogs: Array<{ pluginId: string; pathname: string; contents: string }>;
  warnings: string[];
  issues: PluginModelCatalogMigrationIssue[];
  protectedPluginIds: ReadonlySet<string>;
  directoryError?: unknown;
} {
  const pluginsDir = path.join(agentDir, "plugins");
  const warnings: string[] = [];
  const issues: PluginModelCatalogMigrationIssue[] = [];
  const catalogs: Array<{ pluginId: string; pathname: string; contents: string }> = [];
  const protectedPluginIds = new Set<string>();
  let pluginDirs: readonly string[];
  try {
    pluginDirs =
      directories ?? legacyPluginDirectoryNames(readdirSync(pluginsDir, { withFileTypes: true }));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      recordCatalogMigrationIssue(
        warnings,
        issues,
        "inspection-failed",
        pluginsDir,
        `Could not inspect legacy provider catalogs: ${pluginsDir}`,
      );
    }
    return { catalogs, warnings, issues, protectedPluginIds, directoryError: error };
  }
  for (const pluginDir of pluginDirs) {
    const relativePath = path.join("plugins", pluginDir, PLUGIN_MODEL_CATALOG_FILE);
    const pluginId = decodePluginModelCatalogRelativePathPluginId(relativePath);
    if (!pluginId) {
      continue;
    }
    const pluginPath = path.join(agentDir, "plugins", pluginDir);
    let catalogFiles: Dirent[];
    try {
      catalogFiles = readdirSync(pluginPath, { withFileTypes: true });
    } catch {
      protectedPluginIds.add(pluginId);
      recordCatalogMigrationIssue(
        warnings,
        issues,
        "inspection-failed",
        pluginPath,
        `Could not inspect legacy provider catalogs: ${pluginPath}`,
      );
      continue;
    }
    const sourceFiles = catalogFiles
      .filter((entry) => entry.isFile() && isPluginModelCatalogMigrationFile(entry.name))
      .toSorted((left, right) => {
        if (left.name === PLUGIN_MODEL_CATALOG_FILE) {
          return 1;
        }
        if (right.name === PLUGIN_MODEL_CATALOG_FILE) {
          return -1;
        }
        return left.name.localeCompare(right.name);
      });
    if (sourceFiles.length > 0) {
      protectedPluginIds.add(pluginId);
    }
    const pluginLegacyCatalogs: Array<{
      pluginId: string;
      pathname: string;
      contents: string;
    }> = [];
    let hasUnreadableCatalog = false;
    for (const sourceFile of sourceFiles) {
      const pathname = path.join(pluginPath, sourceFile.name);
      let contents: string | null;
      try {
        contents = readLegacyPluginModelCatalog(pathname);
      } catch {
        hasUnreadableCatalog = true;
        recordCatalogMigrationIssue(
          warnings,
          issues,
          "inspection-failed",
          pathname,
          `Could not read legacy provider catalog: ${pathname}`,
        );
        continue;
      }
      if (contents === null) {
        recordCatalogMigrationIssue(
          warnings,
          issues,
          "source-disappeared",
          pathname,
          `Legacy provider catalog disappeared before migration: ${pathname}`,
        );
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(contents);
      } catch {
        continue;
      }
      if (isGeneratedPluginModelCatalog(parsed)) {
        pluginLegacyCatalogs.push({ pluginId, pathname, contents });
      }
    }
    if (hasUnreadableCatalog) {
      continue;
    }
    if (
      !pluginLegacyCatalogs.some(
        (catalog) => path.basename(catalog.pathname) === PLUGIN_MODEL_CATALOG_FILE,
      ) &&
      new Set(pluginLegacyCatalogs.map((catalog) => catalog.contents)).size > 1
    ) {
      recordCatalogMigrationIssue(
        warnings,
        issues,
        "conflicting-sources",
        pluginPath,
        `Conflicting retained legacy provider catalogs: ${pluginPath}`,
      );
      continue;
    }
    catalogs.push(...pluginLegacyCatalogs);
  }

  return { catalogs, warnings, issues, protectedPluginIds };
}

export function legacyPluginModelCatalogWarning(
  agentDir: string,
  directories?: readonly string[],
): string | undefined {
  const { warnings, catalogs } = inspectLegacyPluginModelCatalogs(agentDir, directories);
  const diagnostics = [
    ...warnings,
    ...catalogs.map(({ pathname }) => `Legacy generated provider catalog: ${pathname}`),
  ];
  return diagnostics.length
    ? `${diagnostics.join("\n")}\nRun openclaw doctor --fix to verify and import legacy provider catalogs.`
    : undefined;
}
