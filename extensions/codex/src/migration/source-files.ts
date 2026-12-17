import fs from "node:fs/promises";
import path from "node:path";
import { coerceErrorMessage, extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  isMigrationDirectory as isDirectory,
  readMigrationJsonObject as readJsonObject,
} from "openclaw/plugin-sdk/migration-runtime";
import { pathExists } from "openclaw/plugin-sdk/security-runtime";
import { CODEX_PLUGINS_MARKETPLACE_NAME } from "../app-server/config.js";

const SKILL_FILENAME = "SKILL.md";
const MAX_SCAN_DEPTH = 6;
const MAX_DISCOVERED_DIRS = 2000;

export type CodexSkillSource = {
  name: string;
  source: string;
  sourceLabel: string;
};

export type CodexPluginMigrationBlockCode =
  | "plugin_disabled"
  | "codex_subscription_required"
  | "codex_account_unavailable"
  | "plugin_read_unavailable"
  | "app_inventory_unavailable"
  | "app_inaccessible"
  | "app_disabled"
  | "app_missing";

export type CodexPluginMigrationAppFact = {
  id: string;
  name: string;
  isAccessible?: boolean;
  isEnabled?: boolean;
};

type CodexPluginMigrationBlock = {
  code: CodexPluginMigrationBlockCode;
  apps?: CodexPluginMigrationAppFact[];
  error?: string;
};

export type CodexPluginSource = {
  name: string;
  source: string;
  migratable: boolean;
  marketplaceName?: typeof CODEX_PLUGINS_MARKETPLACE_NAME;
  pluginName?: string;
  installed?: boolean;
  enabled?: boolean;
  apps?: CodexPluginMigrationAppFact[];
  migrationBlock?: CodexPluginMigrationBlock;
  message?: string;
};

export type CodexMemorySource = {
  id: string;
  label: string;
  path: string;
  probeError?: string;
};

async function discoverSourceDirs<T>(
  params: { root: string | undefined; excludeSystem?: boolean },
  readSource: (dir: string) => Promise<T | undefined>,
): Promise<T[]> {
  if (!params.root || !(await isDirectory(params.root))) {
    return [];
  }
  const discovered: T[] = [];
  async function visit(dir: string, depth: number): Promise<void> {
    if (discovered.length >= MAX_DISCOVERED_DIRS || depth > MAX_SCAN_DEPTH) {
      return;
    }
    if (params.excludeSystem && depth === 1 && path.basename(dir) === ".system") {
      return;
    }
    const source = await readSource(dir);
    if (source !== undefined) {
      discovered.push(source);
      return;
    }
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) {
        await visit(path.join(dir, entry.name), depth + 1);
      }
    }
  }
  await visit(params.root, 0);
  return discovered;
}

export async function discoverSkillDirs(params: {
  root: string | undefined;
  sourceLabel: string;
  excludeSystem?: boolean;
}): Promise<CodexSkillSource[]> {
  return discoverSourceDirs(params, async (dir) =>
    (await pathExists(path.join(dir, SKILL_FILENAME)))
      ? { name: path.basename(dir), source: dir, sourceLabel: params.sourceLabel }
      : undefined,
  );
}

export async function discoverPluginDirs(codexHome: string): Promise<CodexPluginSource[]> {
  const discovered = await discoverSourceDirs<CodexPluginSource>(
    { root: path.join(codexHome, "plugins", "cache") },
    async (dir) => {
      const manifestPath = path.join(dir, ".codex-plugin", "plugin.json");
      if (!(await pathExists(manifestPath))) {
        return undefined;
      }
      const manifest = await readJsonObject(manifestPath);
      const manifestName = typeof manifest.name === "string" ? manifest.name.trim() : "";
      return {
        name: manifestName || path.basename(dir),
        source: dir,
        migratable: false,
        message:
          "Cached Codex plugin bundle found. Review manually unless the plugin is also installed in the source Codex app-server inventory",
      };
    },
  );
  return discovered.toSorted((a, b) => a.source.localeCompare(b.source));
}

async function discoverCodexMemoryFile(
  candidate: CodexMemorySource,
): Promise<CodexMemorySource | undefined> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(candidate.path);
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return undefined;
    }
    return { ...candidate, probeError: coerceErrorMessage(error) };
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Codex memory source must not be a symbolic link: ${candidate.path}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Codex memory source must be a regular file: ${candidate.path}`);
  }
  return candidate;
}

export async function discoverCodexMemorySources(codexHome: string): Promise<CodexMemorySource[]> {
  const memoriesDir = path.join(codexHome, "memories");
  const candidates = [
    {
      id: "memory:codex:MEMORY.md",
      label: "Codex consolidated memory",
      path: path.join(memoriesDir, "MEMORY.md"),
    },
    {
      id: "memory:codex:memory_summary.md",
      label: "Codex memory summary",
      path: path.join(memoriesDir, "memory_summary.md"),
    },
  ];
  return (await Promise.all(candidates.map(discoverCodexMemoryFile))).filter(
    (entry): entry is CodexMemorySource => entry !== undefined,
  );
}
