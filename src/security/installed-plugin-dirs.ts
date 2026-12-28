import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-record-reader.js";
import { resolveUserPath } from "../utils.js";

const IGNORED_INSTALLED_PLUGIN_DIR_NAMES = new Set(["node_modules", ".openclaw-install-backups"]);

function shouldIgnoreInstalledPluginDirName(name: string): boolean {
  const normalized = normalizeOptionalLowercaseString(name);
  return (
    !normalized ||
    IGNORED_INSTALLED_PLUGIN_DIR_NAMES.has(normalized) ||
    normalized.startsWith(".") ||
    normalized.endsWith(".bak") ||
    normalized.includes(".backup-") ||
    normalized.includes(".disabled")
  );
}

export async function listInstalledPluginDirs(params: {
  env?: NodeJS.ProcessEnv;
  stateDir: string;
  onReadError?: (error: unknown, source: "extensions" | "copy" | "record") => void;
}) {
  const extensionsDir = path.join(params.stateDir, "extensions");
  const inventoryErrors = new Set<string>();
  const entries = await fs.readdir(extensionsDir, { withFileTypes: true }).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      inventoryErrors.add(`extensions directory (${code ?? "read error"})`);
      params.onReadError?.(err, "extensions");
    }
    return [];
  });
  const listingFailed = inventoryErrors.size > 0;
  const pluginInstalls = await loadInstalledPluginIndexInstallRecords({
    stateDir: params.stateDir,
    env: params.env,
  });
  const roots = new Map<string, { id: string; recorded: boolean; directoryName?: string }>();
  for (const [id, record] of Object.entries(pluginInstalls)) {
    const location = record.installPath?.trim() || record.sourcePath?.trim();
    if (!location) {
      continue;
    }
    let installPath: string | undefined;
    try {
      installPath = resolveUserPath(location, params.env);
      const root = await fs.realpath(installPath);
      if ((await fs.stat(root)).isDirectory()) {
        roots.set(root, { id, recorded: true });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        const parent = installPath && path.dirname(installPath);
        const copied =
          parent &&
          (path.relative(extensionsDir, parent) === "" ||
            path.relative(await fs.realpath(extensionsDir).catch(() => extensionsDir), parent) ===
              "");
        if (copied && listingFailed) {
          continue;
        }
        inventoryErrors.add(`recorded plugin directory (${code ?? "read error"})`);
        params.onReadError?.(error, copied ? "copy" : "record");
      }
    }
  }
  const base =
    roots.size && entries.length
      ? await fs.realpath(extensionsDir).catch(() => extensionsDir)
      : extensionsDir;
  let extensionCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || shouldIgnoreInstalledPluginDirName(entry.name)) {
      continue;
    }
    extensionCount++;
    const root = path.join(base, entry.name);
    const record = roots.get(root);
    roots.delete(root);
    roots.set(root, {
      id: record?.id ?? entry.name,
      recorded: Boolean(record),
      directoryName: entry.name,
    });
  }
  return { roots, pluginInstalls, extensionsDir, extensionCount, inventoryErrors };
}
