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
  stateDir: string;
  onReadError?: (error: unknown) => void;
}) {
  const extensionsDir = path.join(params.stateDir, "extensions");
  const entries = await fs.readdir(extensionsDir, { withFileTypes: true }).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      params.onReadError?.(err);
    }
    return [];
  });
  const pluginInstalls = await loadInstalledPluginIndexInstallRecords({
    stateDir: params.stateDir,
  });
  const roots = new Map<string, { id: string; recorded: boolean }>();
  for (const [id, record] of Object.entries(pluginInstalls)) {
    const location = record.installPath?.trim() || record.sourcePath?.trim();
    if (!location) {
      continue;
    }
    try {
      const root = await fs.realpath(resolveUserPath(location));
      if ((await fs.stat(root)).isDirectory()) {
        roots.set(root, { id, recorded: true });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        params.onReadError?.(error);
      }
    }
  }
  const base =
    roots.size && entries.length
      ? await fs.realpath(extensionsDir).catch(() => extensionsDir)
      : extensionsDir;
  for (const entry of entries) {
    if (!entry.isDirectory() || shouldIgnoreInstalledPluginDirName(entry.name)) {
      continue;
    }
    const root = path.join(base, entry.name);
    if (!roots.has(root)) {
      roots.set(root, { id: entry.name, recorded: false });
    }
  }
  return { roots, pluginInstalls };
}
