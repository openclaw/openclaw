import type {
  ChannelDoctorConfigMutation,
  ChannelDoctorLegacyConfigRule,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  defineChannelAliasMigration,
  stripRetiredChannelKeys,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { MatrixStreamingMode } from "./types.js";

function parseMatrixStreamingMode(value: unknown): MatrixStreamingMode | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "partial" ||
    normalized === "quiet" ||
    normalized === "progress" ||
    normalized === "off"
    ? normalized
    : null;
}

const streamingAliasMigration = defineChannelAliasMigration<MatrixStreamingMode>({
  channelId: "matrix",
  streaming: {
    defaultMode: "off",
    resolveMode: (entry) => {
      const streaming = isRecord(entry.streaming) ? entry.streaming : null;
      const parsed = parseMatrixStreamingMode(streaming ? streaming.mode : entry.streaming);
      if (parsed) {
        return parsed;
      }
      return entry.streaming === true ? "partial" : "off";
    },
  },
  accountStreamingReplacesRoot: true,
});

export const legacyConfigRules: ChannelDoctorLegacyConfigRule[] =
  streamingAliasMigration.legacyConfigRules;

const MATRIX_USER_ID = /^@[^\s:,@]+:(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i;

function repairTextDmAllowFrom(source: OpenClawConfig, changes: string[], warnings: string[]) {
  const cfg = structuredClone(source);
  const matrix: unknown = cfg.channels?.matrix;
  const accounts = isRecord(matrix) && isRecord(matrix.accounts) ? matrix.accounts : {};
  for (const [prefix, entry] of [
    ["channels.matrix", matrix],
    ...Object.entries(accounts).map(([id, account]) => [`channels.matrix.accounts.${id}`, account]),
  ]) {
    const dm = isRecord(entry) ? entry.dm : undefined;
    const value = isRecord(dm) ? dm.allowFrom : undefined;
    const text =
      typeof value === "string" || typeof value === "number" ? String(value).trim() : undefined;
    const ids = text?.split(/[\s,]+/).filter(Boolean) ?? [];
    if (isRecord(dm) && ids.length > 0 && ids.every((id) => MATRIX_USER_ID.test(id))) {
      dm.allowFrom = ids;
      changes.push(`Changed ${String(prefix)}.dm.allowFrom from text to a list.`);
    } else if (text !== undefined && !(isRecord(dm) && dm.policy === "open" && text === "*")) {
      warnings.push(
        `- ${String(prefix)}.dm.allowFrom is not a list. Write it as a list of user IDs.`,
      );
    }
  }
  return cfg;
}

export function normalizeCompatibilityConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const changes: string[] = [];
  const warnings: string[] = [];
  const withoutJunkStreamMode = stripRetiredChannelKeys({
    cfg,
    channelId: "matrix",
    keys: new Set(["streamMode"]),
    scope: "root-and-accounts",
    onRemove: ({ key, pathPrefix }) =>
      changes.push(`Removed ${pathPrefix}.${key} (never read by the Matrix runtime).`),
  }).config;
  const repaired = repairTextDmAllowFrom(withoutJunkStreamMode, changes, warnings);
  const result = streamingAliasMigration.normalizeChannelConfig({
    cfg: changes.length > 0 ? repaired : cfg,
    changes,
  });
  return warnings.length > 0 ? { ...result, warnings, incomplete: true } : result;
}
