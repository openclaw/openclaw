import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withPluginMigrationProviders } from "../../plugins/migration-provider-runtime.js";
import type { MigrationPlan, MigrationProviderPlugin } from "../../plugins/types.js";
import type { RuntimeEnv } from "../../runtime.js";
import { buildMigrationContext } from "./context.js";
import type { MigrateCommonOptions } from "./types.js";

export async function withMigrationProvider<T>(
  providerId: string,
  config: OpenClawConfig | undefined,
  run: (provider: MigrationProviderPlugin) => Promise<T>,
): Promise<T> {
  return await withPluginMigrationProviders({ cfg: config, providerId }, async (providers) => {
    const provider = providers.find((entry) => entry.id === providerId);
    if (!provider) {
      const available = providers.map((entry) => entry.id);
      const suffix =
        available.length > 0
          ? ` Available providers: ${available.join(", ")}.`
          : ` Run ${formatRecoveryCommand("openclaw migrate list")} to check which providers are available.`;
      throw new Error(`Unknown migration provider "${providerId}".${suffix}`);
    }
    return await run(provider);
  });
}

export function buildMigrationProviderOptions(
  opts: MigrateCommonOptions,
  providerId = opts.provider,
): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {};
  if (providerId === "codex" && opts.verifyPluginApps === true) {
    options.verifyPluginApps = true;
  }
  if (providerId === "codex" && opts.configPatchMode) {
    options.configPatchMode = opts.configPatchMode;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

export async function createMigrationPlan(
  runtime: RuntimeEnv,
  opts: MigrateCommonOptions & { provider: string },
  provider: MigrationProviderPlugin,
): Promise<MigrationPlan> {
  const ctx = buildMigrationContext({
    ...opts,
    providerOptions: buildMigrationProviderOptions(opts),
    runtime,
  });
  return await provider.plan(ctx);
}
