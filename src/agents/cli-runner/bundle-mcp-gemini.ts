import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { applyMergePatch } from "../../config/merge-patch.js";
import { readJson, tryReadJson, writeJson } from "../../infra/json-files.js";
import { compareValidSemver } from "../../infra/semver.js";
import type { BundleMcpConfig } from "../../plugins/bundle-mcp.types.js";
import {
  decodeHeaderEnvPlaceholder,
  isRecord,
  normalizeBundleMcpServerConfig,
  normalizeMcpStringRecord,
} from "../bundle-mcp-adapter.js";
import { withOpenClawMcpCaptureHeader, writeTemporaryBundleMcpJson } from "./bundle-mcp-runtime.js";

/**
 * Keeps literal "$" and "%" through Gemini CLI's two expansions of MCP headers: once when it
 * loads settings, then again with dotenv-expand (and %NAME% on Windows) when it connects.
 * "=" cannot name an environment variable, so neither form can pick up an ambient value.
 */
export function quoteGeminiMcpHeaderText(value: string): string {
  return value.replace(/[$%]/g, (char) => (char === "$" ? "${=:-\\$}" : "%${=}"));
}

const GEMINI_MCP_SERVER_FIELDS = { strings: ["type"], booleans: ["trust"] } as const;

async function readGeminiBaseSettings(
  inheritedEnv: Record<string, string> | undefined,
): Promise<Record<string, unknown>> {
  const settingsPath =
    inheritedEnv?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  const raw = settingsPath?.trim() ? await tryReadJson<unknown>(settingsPath) : undefined;
  return isRecord(raw) ? raw : {};
}

function mergeGeminiWebSearchDisabled(base: Record<string, unknown>): Record<string, unknown> {
  const existing = filterStringEntries(isRecord(base.tools) ? base.tools.exclude : undefined);
  return applyMergePatch(base, {
    tools: { exclude: [...new Set([...existing, "google_web_search"])] },
  }) as Record<string, unknown>;
}

async function writeGeminiSettings(
  settings: Record<string, unknown>,
  inheritedEnv: Record<string, string> | undefined,
  prefix = "openclaw-gemini-mcp-",
) {
  const temporary = await writeTemporaryBundleMcpJson(prefix, settings);
  return {
    env: { ...inheritedEnv, GEMINI_CLI_SYSTEM_SETTINGS_PATH: temporary.filePath },
    cleanup: temporary.cleanup,
  };
}

const GEMINI_USER_SCOPE_MCP_MIN_VERSION = "0.60.0";

export type GeminiUserSettingsAttemptParams = {
  backendPreparedEnv: Record<string, string> | undefined;
  resolvePackageVersion: () => Promise<string | undefined>;
  captureKey?: string;
  restricted?: boolean;
};

function projectGeminiUserSettings(
  user: Record<string, unknown>,
  owned: Record<string, unknown>,
): Record<string, unknown> {
  const userTools = isRecord(user.tools) ? user.tools : {};
  const ownedTools = isRecord(owned.tools) ? owned.tools : {};
  const exclude = [
    ...new Set([
      ...filterStringEntries(userTools.exclude),
      ...filterStringEntries(ownedTools.exclude),
    ]),
  ];
  return {
    ...user,
    mcp: owned.mcp,
    mcpServers: owned.mcpServers,
    ...(exclude.length > 0 ? { tools: { ...userTools, exclude } } : {}),
  };
}

async function linkDirectoryEntries(source: string, target: string, skip: string): Promise<void> {
  const names = await fs.readdir(source).catch((error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  });
  await Promise.all(
    names
      .filter((name) => name !== skip)
      .map((name) => fs.symlink(path.join(source, name), path.join(target, name))),
  );
}

async function keepAttemptEntries(attempt: string, source: string, skip: string): Promise<void> {
  const entries = await fs.readdir(attempt, { withFileTypes: true }).catch((error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  });
  for (const entry of entries) {
    if (entry.name === skip || entry.isSymbolicLink()) {
      continue;
    }
    await fs
      .rename(path.join(attempt, entry.name), path.join(source, entry.name))
      .catch((error: unknown) => {
        const code = extractErrorCode(error);
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOTDIR" && code !== "EISDIR") {
          throw error;
        }
      });
  }
}

async function stageGeminiAttemptHome(sourceHome: string, settings: Record<string, unknown>) {
  const sourceGeminiDir = path.join(sourceHome, ".gemini");
  await Promise.all(
    ["tmp", "history"].map((name) =>
      fs.mkdir(path.join(sourceGeminiDir, name), { recursive: true, mode: 0o700 }),
    ),
  );
  const root = await fs.mkdtemp(
    path.join(path.dirname(sourceHome), `.${path.basename(sourceHome)}-attempt-`),
  );
  const home = path.join(root, "home");
  const geminiDir = path.join(home, ".gemini");
  const remove = () => fs.rm(root, { recursive: true, force: true });
  const cleanup = async () => {
    try {
      await keepAttemptEntries(geminiDir, sourceGeminiDir, "settings.json");
      await keepAttemptEntries(home, sourceHome, ".gemini");
    } finally {
      await remove();
    }
  };
  try {
    await fs.mkdir(geminiDir, { recursive: true, mode: 0o700 });
    await linkDirectoryEntries(sourceHome, home, ".gemini");
    await linkDirectoryEntries(sourceGeminiDir, geminiDir, "settings.json");
    const user = await tryReadJson<unknown>(path.join(sourceGeminiDir, "settings.json"));
    await writeJson(
      path.join(geminiDir, "settings.json"),
      projectGeminiUserSettings(isRecord(user) ? user : {}, settings),
      { trailingNewline: true },
    );
    return { home, cleanup };
  } catch (error) {
    await remove().catch(() => undefined);
    throw error;
  }
}

// Gemini CLI 0.60.0 and later skip a system settings file that is not owned by root.
async function prepareGeminiUserSettingsAttempt(
  owned: Record<string, unknown>,
  params: GeminiUserSettingsAttemptParams,
): Promise<{ env: Record<string, string>; cleanup: () => Promise<void> } | undefined> {
  const stagedHome = params.backendPreparedEnv?.GEMINI_CLI_HOME?.trim();
  if (!stagedHome) {
    return undefined;
  }
  if (params.restricted) {
    // A restricted run carries its settings as user settings in a home staged for that run
    // alone, on every version, so the attempt key is written into that home directly.
    const settingsPath = path.join(stagedHome, ".gemini", "settings.json");
    const selected = params.captureKey ? await tryReadJson<unknown>(settingsPath) : undefined;
    if (
      params.captureKey &&
      isRecord(selected) &&
      isRecord(selected.mcpServers) &&
      isRecord(selected.mcpServers.openclaw)
    ) {
      await writeJson(settingsPath, withOpenClawMcpCaptureHeader(selected, params.captureKey), {
        mode: 0o600,
        trailingNewline: true,
      });
    }
    return undefined;
  }
  if (process.platform === "win32" || process.getuid?.() === 0) {
    return undefined;
  }
  const packageVersion = await params.resolvePackageVersion();
  const comparison = packageVersion
    ? compareValidSemver(packageVersion, GEMINI_USER_SCOPE_MCP_MIN_VERSION)
    : null;
  if (comparison === null || comparison < 0) {
    return undefined;
  }
  const settings =
    params.captureKey && isRecord(owned.mcpServers) && isRecord(owned.mcpServers.openclaw)
      ? withOpenClawMcpCaptureHeader(owned, params.captureKey)
      : owned;
  const attemptHome = await stageGeminiAttemptHome(stagedHome, settings);
  return { env: { GEMINI_CLI_HOME: attemptHome.home }, cleanup: attemptHome.cleanup };
}

export async function writeGeminiWebSearchDisabledSettings(
  inheritedEnv: Record<string, string> | undefined,
) {
  return await writeGeminiSettings(
    mergeGeminiWebSearchDisabled(await readGeminiBaseSettings(inheritedEnv)),
    inheritedEnv,
  );
}

export async function writeGeminiSystemSettings(
  mergedConfig: BundleMcpConfig,
  inheritedEnv: Record<string, string> | undefined,
  mcpToolsDeny?: Record<string, string[]>,
  webSearchEnabled?: boolean,
) {
  const base = await readGeminiBaseSettings(inheritedEnv);
  const mcpServers = Object.fromEntries(
    Object.entries(mergedConfig.mcpServers).flatMap(([name, server]) => {
      const deniedTools =
        mcpToolsDeny && Object.hasOwn(mcpToolsDeny, name) ? mcpToolsDeny[name] : undefined;
      const next = normalizeBundleMcpServerConfig(server, GEMINI_MCP_SERVER_FIELDS);
      const headers = normalizeMcpStringRecord(server.headers);
      if (headers) {
        next.headers = Object.fromEntries(
          Object.entries(headers).map(([headerName, value]) => {
            const decoded = decodeHeaderEnvPlaceholder(value);
            if (!decoded) {
              return [headerName, value];
            }
            const resolved = inheritedEnv?.[decoded.envVar] ?? process.env[decoded.envVar] ?? "";
            return [headerName, decoded.bearer ? `Bearer ${resolved}` : resolved];
          }),
        );
      }
      const toolFilter = isRecord(server.toolFilter) ? server.toolFilter : {};
      const included = filterStringEntries(toolFilter.include);
      if (included.length > 0) {
        const existing = filterStringEntries(server.includeTools);
        const finalIncluded =
          existing.length > 0
            ? included.filter((toolName) => existing.includes(toolName)).toSorted()
            : [...new Set(included)].toSorted();
        if (finalIncluded.length === 0) {
          return [];
        }
        next.includeTools = finalIncluded;
      }
      const filteredDenied = filterStringEntries(toolFilter.exclude);
      if (deniedTools?.length || filteredDenied.length > 0) {
        const existing = filterStringEntries(server.excludeTools);
        next.excludeTools = [
          ...new Set([...existing, ...filteredDenied, ...(deniedTools ?? [])]),
        ].toSorted();
      }
      return [[name, next]];
    }),
  );
  const applySearchSetting = (target: Record<string, unknown>) =>
    webSearchEnabled === false ? mergeGeminiWebSearchDisabled(target) : target;
  const ownedMcp = { mcp: { allowed: Object.keys(mcpServers) }, mcpServers };
  const owned = applySearchSetting(ownedMcp);
  const settings = applySearchSetting(applyMergePatch(base, ownedMcp) as Record<string, unknown>);
  return {
    ...(await writeGeminiSettings(settings, inheritedEnv)),
    prepareCaptureAttempt: async (captureKey: string, env: Record<string, string> | undefined) => {
      const selected = await readJson<Record<string, unknown>>(
        env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "",
      );
      return await writeGeminiSettings(
        isRecord(selected.mcpServers) && isRecord(selected.mcpServers.openclaw)
          ? withOpenClawMcpCaptureHeader(selected, captureKey)
          : selected,
        env,
        "openclaw-gemini-mcp-attempt-",
      );
    },
    prepareUserSettingsAttempt: (params: GeminiUserSettingsAttemptParams) =>
      prepareGeminiUserSettingsAttempt(owned, params),
  };
}
