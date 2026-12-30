import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../utils.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const SKILL_WORKSHOP_PLUGIN_ID = "skill-workshop";

function hasSkillWorkshopPluginMigrationMarker(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.meta) &&
    isRecord(value.meta.migrations) &&
    value.meta.migrations.skillWorkshopPlugin === true
  );
}

const isWorkshopId = (id: unknown) =>
  typeof id === "string" && id.trim().toLowerCase() === SKILL_WORKSHOP_PLUGIN_ID;

function allowlistOmitsWorkshop(allow: unknown): allow is unknown[] {
  return Array.isArray(allow) && allow.length > 0 && !allow.some(isWorkshopId);
}

export function materializeSkillWorkshopPlugin(
  cfg: OpenClawConfig,
  previousConfig: unknown = cfg,
): { config: OpenClawConfig; changes: string[] } {
  if (hasSkillWorkshopPluginMigrationMarker(previousConfig)) {
    return { config: cfg, changes: [] };
  }
  const previous =
    isRecord(previousConfig) && isRecord(previousConfig.plugins)
      ? previousConfig.plugins
      : undefined;
  const changes: string[] = [];
  const plugins = cfg.plugins ? { ...cfg.plugins } : undefined;
  if (plugins && isRecord(plugins.entries)) {
    const previousEntries = isRecord(previous?.entries) ? previous.entries : {};
    const entries = { ...plugins.entries };
    for (const id of Object.keys(entries)) {
      if (isWorkshopId(id) && isDeepStrictEqual(entries[id], previousEntries[id])) {
        delete entries[id];
        changes.push(
          `Removed plugins.entries.${id}; it was ignored while Skill Workshop was built in.`,
        );
      }
    }
    plugins.entries = entries;
  }
  const previousDeny = Array.isArray(previous?.deny) ? previous.deny : [];
  if (
    plugins &&
    Array.isArray(plugins.deny) &&
    plugins.deny.some(isWorkshopId) &&
    previousDeny.some(isWorkshopId)
  ) {
    plugins.deny = plugins.deny.filter((id) => !isWorkshopId(id));
    changes.push(
      "Removed skill-workshop from plugins.deny; it was ignored while Skill Workshop was built in.",
    );
  }
  if (plugins && allowlistOmitsWorkshop(plugins.allow) && allowlistOmitsWorkshop(previous?.allow)) {
    plugins.allow = [...plugins.allow, SKILL_WORKSHOP_PLUGIN_ID];
    changes.push(
      "Added skill-workshop to plugins.allow; Skill Workshop ran outside the allowlist while it was built in.",
    );
  }
  return {
    config: {
      ...cfg,
      ...(plugins ? { plugins } : {}),
      meta: { ...cfg.meta, migrations: { ...cfg.meta?.migrations, skillWorkshopPlugin: true } },
    },
    changes,
  };
}

export function projectSkillWorkshopPluginPolicy<T extends OpenClawConfig>(
  cfg: T,
): { config: T; ignored: boolean } {
  const plugins = cfg.plugins;
  if (hasSkillWorkshopPluginMigrationMarker(cfg) || !plugins) {
    return { config: cfg, ignored: false };
  }
  const entries = Object.entries(isRecord(plugins.entries) ? plugins.entries : {}).filter(
    ([id]) => !isWorkshopId(id),
  );
  const deny = Array.isArray(plugins.deny)
    ? plugins.deny.filter((id) => !isWorkshopId(id))
    : plugins.deny;
  if (
    entries.length === Object.keys(isRecord(plugins.entries) ? plugins.entries : {}).length &&
    deny?.length === plugins.deny?.length
  ) {
    return { config: cfg, ignored: false };
  }
  return {
    config: {
      ...cfg,
      plugins: {
        ...plugins,
        ...(plugins.entries ? { entries: Object.fromEntries(entries) } : {}),
        ...(deny ? { deny } : {}),
      },
    },
    ignored: true,
  };
}

export function stampSkillWorkshopPluginMigration(
  cfg: OpenClawConfig,
  previousConfig: unknown,
): OpenClawConfig {
  const migrated = materializeSkillWorkshopPlugin(cfg, previousConfig);
  return migrated.changes.length === 0 ? migrated.config : cfg;
}

export function findSkillWorkshopPolicyWriteRefusal(params: {
  previousConfig: OpenClawConfig;
  nextConfig: unknown;
  writesPlugins: boolean;
}): string | undefined {
  return params.writesPlugins &&
    !hasSkillWorkshopPluginMigrationMarker(params.nextConfig) &&
    projectSkillWorkshopPluginPolicy(params.previousConfig).ignored
    ? 'skill-workshop plugin policy written while Skill Workshop was built in must be migrated first. Run "openclaw doctor --fix", then retry.'
    : undefined;
}

function pickSkillWorkshopSettings(source: unknown): Record<string, unknown> {
  const record = isRecord(source) ? source : {};
  const autonomous = isRecord(record.autonomous) ? record.autonomous : {};
  const picked: Record<string, unknown> = {};
  const pickedAutonomous = Object.fromEntries(
    ["mode", "channelNotices"].flatMap((key) =>
      autonomous[key] === undefined ? [] : [[key, autonomous[key]]],
    ),
  );
  if (Object.keys(pickedAutonomous).length > 0) {
    picked.autonomous = pickedAutonomous;
  }
  if (record.maxSkillBytes !== undefined) {
    picked.maxSkillBytes = record.maxSkillBytes;
  }
  return picked;
}

export function moveSkillWorkshopSettings(raw: Record<string, unknown>): string[] {
  const skills = isRecord(raw.skills) ? raw.skills : undefined;
  if (!skills || !Object.hasOwn(skills, "workshop")) {
    return [];
  }
  const moved = pickSkillWorkshopSettings(skills.workshop);
  delete skills.workshop;
  if (Object.keys(skills).length === 0) {
    delete raw.skills;
  }
  const plugins = isRecord(raw.plugins) ? raw.plugins : {};
  const entries = isRecord(plugins.entries) ? plugins.entries : {};
  const entry = isRecord(entries[SKILL_WORKSHOP_PLUGIN_ID])
    ? entries[SKILL_WORKSHOP_PLUGIN_ID]
    : {};
  const current = isRecord(entry.config) ? entry.config : {};
  const autonomous = {
    ...(isRecord(moved.autonomous) ? moved.autonomous : {}),
    ...(isRecord(current.autonomous) ? current.autonomous : {}),
  };
  const config = {
    ...moved,
    ...current,
    ...(Object.keys(autonomous).length > 0 ? { autonomous } : {}),
  };
  raw.plugins = {
    ...plugins,
    entries: { ...entries, [SKILL_WORKSHOP_PLUGIN_ID]: { ...entry, config } },
  };
  const meta = isRecord(raw.meta) ? raw.meta : {};
  const migrations = isRecord(meta.migrations) ? meta.migrations : {};
  raw.meta = { ...meta, migrations: { ...migrations, skillWorkshopPlugin: true } };
  return [`Moved skills.workshop to plugins.entries.${SKILL_WORKSHOP_PLUGIN_ID}.config.`];
}
