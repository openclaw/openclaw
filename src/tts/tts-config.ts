import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  asNonArrayRecord,
  asOptionalRecord as asObjectRecord,
  isRecord as isPlainObject,
} from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.js";
import type { TtsAutoMode, TtsConfig, TtsMode, TtsProvider } from "../config/types.tts.js";
import { mergeDeep } from "../infra/deep-merge.js";
import { hasErrnoCode } from "../infra/errno.js";
import { normalizeAccountId } from "../routing/session-key.js";
import { resolveConfigDir, resolveUserPath } from "../utils.js";
import { normalizeTtsAutoMode } from "./tts-auto-mode.js";
import type { PreparedTtsPreferences } from "./tts-preferences.js";
export { normalizeTtsAutoMode } from "./tts-auto-mode.js";

const TTS_CONFIG_RESERVED_KEYS = new Set([
  "auto",
  "enabled",
  "maxTextLength",
  "mode",
  "modelOverrides",
  "persona",
  "personas",
  "prefsPath",
  "provider",
  "providers",
  "summaryModel",
  "timeoutMs",
]);

export function isTtsConfigReservedKey(key: string): boolean {
  return TTS_CONFIG_RESERVED_KEYS.has(key);
}

/** Routing context used to layer global, agent, channel, and account TTS config. */
export type TtsConfigResolutionContext = {
  agentId?: string;
  channelId?: string;
  accountId?: string;
};

function resolveRecordEntry<T>(
  entries: Record<string, T> | undefined,
  id: string | undefined,
  normalize: (value: string) => string,
): T | undefined {
  const normalizedId = normalizeOptionalString(id);
  if (!entries || !normalizedId) {
    return undefined;
  }
  if (Object.hasOwn(entries, normalizedId)) {
    return entries[normalizedId];
  }
  const normalized = normalize(normalizedId);
  const key = Object.keys(entries).find((candidate) => normalize(candidate) === normalized);
  return key ? entries[key] : undefined;
}

function asTtsConfig(value: unknown): TtsConfig | undefined {
  return isPlainObject(value) ? (value as TtsConfig) : undefined;
}

/** Resolve effective TTS config after applying global, agent, channel, and account layers. */
export function resolveEffectiveTtsConfig(
  cfg: OpenClawConfig,
  contextOrAgentId?: string | TtsConfigResolutionContext,
): TtsConfig {
  const context =
    typeof contextOrAgentId === "string" ? { agentId: contextOrAgentId } : (contextOrAgentId ?? {});
  const base = cfg.tts ?? {};
  const agentOverride = context.agentId ? resolveAgentConfig(cfg, context.agentId)?.tts : undefined;
  const channelConfig = isPlainObject(cfg.channels)
    ? asObjectRecord(
        resolveRecordEntry(cfg.channels, context.channelId, normalizeLowercaseStringOrEmpty),
      )
    : undefined;
  const channelOverride = asTtsConfig(channelConfig?.tts);
  const accounts = isPlainObject(channelConfig?.accounts) ? channelConfig.accounts : undefined;
  const accountConfig = resolveRecordEntry(accounts, context.accountId, normalizeAccountId);
  const accountOverride = asTtsConfig(asObjectRecord(accountConfig)?.tts);
  let merged: unknown = base;
  for (const override of [agentOverride, channelOverride, accountOverride]) {
    merged = mergeDeep(merged, override ?? {});
  }
  return merged as TtsConfig;
}

/** Resolve the configured TTS mode, defaulting to final-answer synthesis. */
export function resolveConfiguredTtsMode(
  cfg: OpenClawConfig,
  contextOrAgentId?: string | TtsConfigResolutionContext,
): TtsMode {
  return resolveEffectiveTtsConfig(cfg, contextOrAgentId).mode ?? "final";
}

export function resolveTtsPrefsPathValue(
  prefsPath: string | undefined,
  machinePrefsPath: () => string | undefined,
): string {
  if (prefsPath?.trim()) {
    return resolveUserPath(prefsPath.trim());
  }
  const envPath = process.env.OPENCLAW_TTS_PREFS?.trim();
  if (envPath) {
    return resolveUserPath(envPath);
  }
  const machinePath = machinePrefsPath()?.trim();
  if (machinePath) {
    return resolveUserPath(machinePath);
  }
  return path.join(resolveConfigDir(process.env), "settings", "tts.json");
}

export type TtsUserPrefs = {
  tts?: {
    auto?: TtsAutoMode;
    enabled?: boolean;
    provider?: TtsProvider;
    persona?: string | null;
    maxLength?: number;
    summarize?: boolean;
  };
};

export function readTtsPrefs(prefsPath: string, options?: { forUpdate?: boolean }): TtsUserPrefs {
  try {
    return parseTtsPrefs(readFileSync(prefsPath, "utf8"));
  } catch (cause) {
    return handlePrefsReadError(prefsPath, cause, options?.forUpdate);
  }
}

export async function readTtsPrefsAsync(prefsPath: string): Promise<TtsUserPrefs> {
  try {
    return parseTtsPrefs(await readFile(prefsPath, "utf8"));
  } catch (cause) {
    return handlePrefsReadError(prefsPath, cause);
  }
}

function parseTtsPrefs(contents: string): TtsUserPrefs {
  return asNonArrayRecord(JSON.parse(contents)) as TtsUserPrefs;
}

function handlePrefsReadError(prefsPath: string, cause: unknown, forUpdate = false): TtsUserPrefs {
  if (hasErrnoCode(cause, "ENOENT")) {
    // Missing preferences are a normal first-run state.
    return {};
  }
  const error = new Error(
    `Unable to read TTS preferences at ${prefsPath}. Repair the file or its permissions.`,
    { cause },
  );
  if (forUpdate) {
    throw error;
  }
  console.warn(`[tts] ${error.message} Using configured defaults.`);
  return {};
}

export function resolveTtsAutoModeFromPrefs(prefs: TtsUserPrefs): TtsAutoMode | undefined {
  const auto = normalizeTtsAutoMode(prefs.tts?.auto);
  if (auto) {
    return auto;
  }
  if (typeof prefs.tts?.enabled === "boolean") {
    return prefs.tts.enabled ? "always" : "off";
  }
  return undefined;
}

/** Return whether this payload should attempt TTS based on session, prefs, and config. */
export async function shouldAttemptTtsPayload(params: {
  cfg: OpenClawConfig;
  preparedTtsPreferences: PreparedTtsPreferences;
  ttsAuto?: string;
  agentId?: string;
  channelId?: string;
  accountId?: string;
}): Promise<boolean> {
  const sessionAuto = normalizeTtsAutoMode(params.ttsAuto);
  return (sessionAuto ?? (await resolveConfiguredTtsAutoMode(params))) !== "off";
}

async function resolveConfiguredTtsAutoMode(
  params: Parameters<typeof shouldAttemptTtsPayload>[0],
  raw = resolveEffectiveTtsConfig(params.cfg, params),
): Promise<TtsAutoMode> {
  const scopedPrefsPath = (raw as TtsConfig & { prefsPath?: string }).prefsPath;
  const prefsAuto = resolveTtsAutoModeFromPrefs(
    await readTtsPrefsAsync(
      resolveTtsPrefsPathValue(
        scopedPrefsPath,
        () => params.preparedTtsPreferences.machinePrefsPath,
      ),
    ),
  );
  return prefsAuto ?? resolveTtsAutoModeFromPrefs({ tts: raw }) ?? "off";
}

export async function resolveTtsDirectiveAutoMode(
  params: Parameters<typeof shouldAttemptTtsPayload>[0],
): Promise<TtsAutoMode> {
  const sessionAuto = normalizeTtsAutoMode(params.ttsAuto);
  if (sessionAuto === "off") {
    return "off";
  }
  const raw = resolveEffectiveTtsConfig(params.cfg, params);
  if (raw.modelOverrides?.enabled === false) {
    return "off";
  }
  return sessionAuto ?? resolveConfiguredTtsAutoMode(params, raw);
}

/** Return whether TTS directive markup should be stripped from user-visible text. */
export async function shouldCleanTtsDirectiveText(
  params: Parameters<typeof shouldAttemptTtsPayload>[0],
): Promise<boolean> {
  return (await resolveTtsDirectiveAutoMode(params)) !== "off";
}
