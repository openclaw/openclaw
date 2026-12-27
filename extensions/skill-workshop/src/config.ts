import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type SkillsWorkshopAutonomousMode = "off" | "propose" | "auto";

type SkillWorkshopConfig = {
  autonomous: {
    mode: SkillsWorkshopAutonomousMode;
    channelNotices: boolean;
  };
  maxSkillBytes: number;
};

function isMode(value: unknown): value is SkillsWorkshopAutonomousMode {
  return value === "off" || value === "propose" || value === "auto";
}

export function resolveSkillWorkshopConfig(
  config?: ReturnType<PluginRuntime["config"]["current"]>,
): SkillWorkshopConfig {
  const raw = config?.plugins?.entries?.["skill-workshop"]?.config;
  const autonomous = isRecord(raw?.autonomous) ? raw.autonomous : undefined;
  const maxSkillBytes = typeof raw?.maxSkillBytes === "number" ? raw.maxSkillBytes : 40_000;
  return {
    autonomous: {
      mode: isMode(autonomous?.mode) ? autonomous.mode : "auto",
      channelNotices: autonomous?.channelNotices === true,
    },
    maxSkillBytes: Math.min(Math.max(maxSkillBytes, 1024), 200_000),
  };
}
