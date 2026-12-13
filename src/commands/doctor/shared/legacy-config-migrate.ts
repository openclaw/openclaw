import { getDeferredPluginMigrationConfigFacts } from "../../../config/deferred-plugin-migration-config.js";
import { inheritLegacyDefaultAgentId } from "../../../config/legacy.default-agent-owner.js";
import type { OpenClawConfig } from "../../../config/types.js";
import type { ValidateConfigWithPluginsParams } from "../../../config/validation-plugin-rules.js";
import { validateConfigObjectRawWithPlugins } from "../../../config/validation.js";
import {
  applyLegacyDoctorMigrations,
  type LegacyDoctorMigrationOptions,
} from "./legacy-config-compat.js";

export function migrateLegacyConfig(
  raw: unknown,
  options: LegacyDoctorMigrationOptions,
  semanticValidation?: ValidateConfigWithPluginsParams["semanticValidation"],
): {
  config: OpenClawConfig | null;
  sourceConfig?: OpenClawConfig;
  changes: string[];
  warnings?: string[];
  partiallyValid?: boolean;
} {
  const { context } = options;
  const { next, changes, warnings } = applyLegacyDoctorMigrations(raw, options);
  const diagnostics = { changes, ...(warnings?.length ? { warnings } : {}) };
  if (!next) {
    return { config: null, ...diagnostics };
  }
  const resolvedCandidate =
    context && context.resolvedRaw !== raw
      ? (applyLegacyDoctorMigrations(context.resolvedRaw, options).next ?? context.resolvedRaw)
      : next;
  const validated = validateConfigObjectRawWithPlugins(resolvedCandidate, {
    semanticValidation,
    deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(context?.resolvedRaw ?? raw),
  });
  if (!validated.ok) {
    changes.push("Migration applied; other validation issues remain — run doctor to review.");
    return { config: next as OpenClawConfig, ...diagnostics, partiallyValid: true };
  }
  return {
    config: inheritLegacyDefaultAgentId(resolvedCandidate, validated.config),
    sourceConfig: next as OpenClawConfig,
    ...diagnostics,
  };
}
