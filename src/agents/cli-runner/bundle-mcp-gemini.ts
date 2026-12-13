import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { applyMergePatch } from "../../config/merge-patch.js";
import { readJson, tryReadJson, writeJson } from "../../infra/json-files.js";
import type { BundleMcpConfig } from "../../plugins/bundle-mcp.types.js";
import {
  decodeHeaderEnvPlaceholder,
  isRecord,
  normalizeBundleMcpServerConfig,
  normalizeMcpStringRecord,
} from "../bundle-mcp-adapter.js";
import { withOpenClawMcpCaptureHeader, writeTemporaryBundleMcpJson } from "./bundle-mcp-runtime.js";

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

function projectGeminiUserSettings(
  user: Record<string, unknown>,
  selected: Record<string, unknown>,
): Record<string, unknown> {
  const userTools = isRecord(user.tools) ? user.tools : {};
  const selectedTools = isRecord(selected.tools) ? selected.tools : {};
  const exclude = [
    ...new Set([
      ...filterStringEntries(userTools.exclude),
      ...filterStringEntries(selectedTools.exclude),
    ]),
  ];
  return {
    ...user,
    ...(isRecord(selected.mcp) ? { mcp: selected.mcp } : {}),
    ...(isRecord(selected.mcpServers) ? { mcpServers: selected.mcpServers } : {}),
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

// Gemini CLI 0.60.0 and later skip a system settings file that is not root-owned, so
// the attempt also needs the MCP entries in user scope. The attempt home links every
// entry of the staged home except the user settings file, so sessions, resume and
// credentials stay in the staged home while each attempt keeps its own capture key.
async function stageGeminiAttemptHome(sourceHome: string, settings: Record<string, unknown>) {
  const sourceGeminiDir = path.join(sourceHome, ".gemini");
  await Promise.all(
    ["tmp", "history"].map((name) =>
      fs.mkdir(path.join(sourceGeminiDir, name), { recursive: true, mode: 0o700 }),
    ),
  );
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gemini-home-"));
  const cleanup = () => fs.rm(root, { recursive: true, force: true });
  try {
    const home = path.join(root, "home");
    const geminiDir = path.join(home, ".gemini");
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
    await cleanup().catch(() => undefined);
    throw error;
  }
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
            // Gemini needs concrete headers, using the inherited run env before process env.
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
  const settings = applyMergePatch(
    webSearchEnabled === false ? mergeGeminiWebSearchDisabled(base) : base,
    {
      mcp: {
        allowed: Object.keys(mcpServers),
      },
      mcpServers,
    },
  ) as Record<string, unknown>;
  return {
    ...(await writeGeminiSettings(settings, inheritedEnv)),
    prepareCaptureAttempt: async (captureKey: string, env: Record<string, string> | undefined) => {
      const selected = await readJson<Record<string, unknown>>(
        env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "",
      );
      const attemptSettings =
        isRecord(selected.mcpServers) && isRecord(selected.mcpServers.openclaw)
          ? withOpenClawMcpCaptureHeader(selected, captureKey)
          : selected;
      const attempt = await writeGeminiSettings(
        attemptSettings,
        env,
        "openclaw-gemini-mcp-attempt-",
      );
      // Only a home staged by the backend for this run is projected; a home the user
      // configured keeps its own settings untouched.
      const stagedHome = env?.GEMINI_CLI_HOME;
      if (!stagedHome || stagedHome === inheritedEnv?.GEMINI_CLI_HOME) {
        return attempt;
      }
      const attemptHome = await stageGeminiAttemptHome(stagedHome, attemptSettings).catch(
        async (error: unknown) => {
          await attempt.cleanup();
          throw error;
        },
      );
      return {
        env: { ...attempt.env, GEMINI_CLI_HOME: attemptHome.home },
        cleanup: async () => {
          await Promise.all([attempt.cleanup(), attemptHome.cleanup()]);
        },
      };
    },
  };
}
