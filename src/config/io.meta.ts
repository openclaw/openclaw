import { isDeepStrictEqual } from "node:util";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { writeConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { VERSION } from "../version.js";
import { getConfigValueAtPath, unsetConfigValueAtPath } from "./config-paths.js";
import { resolveConfigWriteTouchedVersion } from "./implicit-primary-era.js";
import { hasEarlierMemoryEmbeddingIndex } from "./memory-embedding-index-evidence.js";
import { materializeModelPolicyAllowlist } from "./model-policy-allowlist-migration.js";
import { cloneConfigWithResolutionFacts } from "./resolution-facts.js";
import { materializeSkillLibraryToolSplit } from "./skill-library-tool-split-migration.js";
import { stampSkillWorkshopPluginMigration } from "./skill-workshop-plugin-migration.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export const AUTO_MANAGED_CONFIG_META_PATHS = [
  ["meta", "lastTouchedVersion"],
  ["meta", "migrations", "modelPolicyAllowlist"],
  ["meta", "migrations", "utilityModelSeparation"],
  ["meta", "migrations", "skillWorkshopPlugin"],
  ["meta", "migrations", "skillLibraryToolSplit"],
  ["meta", "migrations", "explicitMemoryProvider"],
] as const;

export function hasWebhookMigrationProgress(
  previous: OpenClawConfig,
  next: OpenClawConfig,
): boolean {
  const before = previous.meta?.migrations?.webhookListeners;
  const after = next.meta?.migrations?.webhookListeners;
  return before !== true && after !== undefined && !isDeepStrictEqual(before, after);
}

export function projectWebhookMigrationIncludeWrite(
  previous: OpenClawConfig,
  next: OpenClawConfig,
) {
  if (!hasWebhookMigrationProgress(previous, next)) {
    return undefined;
  }
  const completed = next.meta?.migrations?.webhookListeners;
  const before = previous.meta?.migrations?.webhookListeners;
  const paths = Object.entries(completed === true ? {} : (completed ?? {})).flatMap(
    ([channelId, fields]) =>
      typeof before === "object" && Object.hasOwn(before, channelId)
        ? []
        : fields.filter((field) => {
            const value = getConfigValueAtPath(next, field);
            return (
              field[0] === "channels" &&
              field[1] === channelId &&
              (field.length === 3 || (field.length === 5 && field[2] === "accounts")) &&
              getConfigValueAtPath(previous, field) === undefined &&
              (field.at(-1) === "legacyWebhook"
                ? asNullableRecord(value) !== null
                : field.at(-1) === "enabled" && value === true)
            );
          }),
  );
  const config = cloneConfigWithResolutionFacts(next);
  for (const field of paths) {
    unsetConfigValueAtPath(config, field, previous);
  }
  return { config, paths };
}

export async function prepareConfigWriteMetadata(
  cfg: OpenClawConfig,
  version?: string,
  previousConfig?: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options: { databaseAccess?: "none"; resolvedPreviousConfig?: unknown } = {},
): Promise<OpenClawConfig> {
  const previousMeta = asNullableRecord(asNullableRecord(previousConfig)?.meta);
  const explicitMemoryProvider =
    asNullableRecord(previousMeta?.migrations)?.explicitMemoryProvider === true ||
    ((previousConfig === null ||
      (previousConfig !== undefined && !previousMeta?.lastTouchedVersion)) &&
      options.databaseAccess !== "none" &&
      !(await hasEarlierMemoryEmbeddingIndex(
        options.resolvedPreviousConfig ?? previousConfig ?? cfg,
        env,
      )));
  const created: OpenClawConfig =
    explicitMemoryProvider && cfg.meta?.migrations?.explicitMemoryProvider !== true
      ? {
          ...cfg,
          meta: {
            ...cfg.meta,
            migrations: { ...cfg.meta?.migrations, explicitMemoryProvider: true },
          },
        }
      : cfg;
  return stampConfigWriteMetadata(created, version, previousConfig, env);
}

export function stampConfigWriteMetadata(
  cfg: OpenClawConfig,
  version?: string,
  previousConfig?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): OpenClawConfig {
  const migrationStamped =
    previousConfig === undefined
      ? cfg
      : materializeSkillLibraryToolSplit(
          stampSkillWorkshopPluginMigration(
            materializeModelPolicyAllowlist(cfg, previousConfig).config,
            previousConfig,
          ),
          previousConfig,
        ).config;
  if (resolveUpdateRehearsalRoot(env)) {
    const { meta: beforeMeta, ...before } = cfg;
    const { meta: afterMeta, ...after } = migrationStamped;
    const removedMarker =
      (beforeMeta?.migrations?.modelPolicyAllowlist &&
        !afterMeta?.migrations?.modelPolicyAllowlist) ||
      (beforeMeta?.migrations?.skillWorkshopPlugin &&
        !afterMeta?.migrations?.skillWorkshopPlugin) ||
      (beforeMeta?.migrations?.skillLibraryToolSplit &&
        !afterMeta?.migrations?.skillLibraryToolSplit);
    return !removedMarker && isDeepStrictEqual(before, after) ? cfg : migrationStamped;
  }
  return {
    ...migrationStamped,
    meta: {
      ...migrationStamped.meta,
      lastTouchedVersion:
        version ??
        resolveConfigWriteTouchedVersion(
          migrationStamped,
          previousConfig === undefined ? cfg : previousConfig,
          VERSION,
        ),
    },
  };
}

export async function resolveConfigWriteStateSelection(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<Result<DatabaseEngineSelection, unknown>> {
  const owned = getDatabaseEngineSelection();
  if (owned) {
    return ok(owned);
  }
  try {
    const { resolveDatabaseEngineSelection } = await import("../infra/database-engine/config.js");
    return ok(await resolveDatabaseEngineSelection(config, env));
  } catch (error) {
    return err(error);
  }
}

export function withConfigWriteState<T>(
  selection: Awaited<ReturnType<typeof resolveConfigWriteStateSelection>> | undefined,
  run: () => T,
): T | null {
  return selection?.ok ? withDatabaseEngineSelection(selection.value, run) : null;
}

export async function recordConfigWriteMetadata(
  deps: { env: NodeJS.ProcessEnv; logger: Pick<typeof console, "warn"> },
  selection: Awaited<ReturnType<typeof resolveConfigWriteStateSelection>> | undefined,
  now: string = new Date().toISOString(),
): Promise<void> {
  if (!selection) {
    return;
  }
  try {
    if (!selection.ok) {
      throw selection.error;
    }
    await withDatabaseEngineSelection(selection.value, () =>
      writeConfigMachineStateAsync("config.lastTouchedAt", now, { env: deps.env }),
    );
  } catch (error) {
    deps.logger.warn(`Config metadata state update failed: ${formatErrorMessage(error)}`);
  }
}
