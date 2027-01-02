import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { assertConfigWriteAllowedInCurrentMode } from "../config/config.js";
import type { PreparedPluginUninstall } from "../plugins/management-uninstall.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { resolvePluginLifecycleGateway } from "./plugins-lifecycle-client.js";
import { runWithLocalPluginState } from "./plugins-local-state.js";

export type PluginUninstallOptions = {
  keepFiles?: boolean;
  /** @deprecated Use keepFiles. */
  keepConfig?: boolean;
  force?: boolean;
  approvedPluginId?: string;
  dryRun?: boolean;
  invalidateRuntimeCache?: boolean;
  beforePersistentApply?: () => void;
};

export async function runPluginUninstallCommand(
  ids: string[],
  opts: PluginUninstallOptions = {},
  runtime: RuntimeEnv = defaultRuntime,
): Promise<void> {
  if (!opts.dryRun) {
    assertConfigWriteAllowedInCurrentMode();
  }
  const gateway =
    opts.dryRun || opts.beforePersistentApply ? null : await resolvePluginLifecycleGateway();
  const { preparePluginUninstall, uninstallPluginWithPolicy } =
    await import("../plugins/management-uninstall.js");
  const { formatUninstallActionLabels, resolveUninstallChannelConfigKeys } =
    await import("../plugins/uninstall.js");
  const { PromptInputClosedError, promptYesNo } = await import("./prompt.js");
  const keepFiles = Boolean(opts.keepFiles || opts.keepConfig);
  const printPreview = async (preview: PreparedPluginUninstall) => {
    const channelConfigKeys =
      preview.plan.actions.channelConfig && Object.hasOwn(preview.installRecords, preview.pluginId)
        ? resolveUninstallChannelConfigKeys(preview.pluginId, {
            channelIds: preview.channelIds,
          }).filter((key) => Object.hasOwn(preview.snapshot.config.channels ?? {}, key))
        : [];
    const labels = formatUninstallActionLabels(preview.plan.actions, { channelConfigKeys });
    if (preview.plan.directoryRemoval) {
      labels.push(`directory: ${shortenHomePath(preview.plan.directoryRemoval.target)}`);
      for (const target of preview.plan.directoryRemoval.additionalTargets ?? []) {
        labels.push(`directory: ${shortenHomePath(target)}`);
      }
    }
    const retainedLabels = (preview.plan.directoryRemoval?.retainedTargets ?? []).map(
      (target) => `directory: ${shortenHomePath(target)}`,
    );
    const pluginId = terminalText`${preview.pluginId}`;
    runtime.log(
      `Plugin: ${theme.command(terminalText`${preview.name}`)}${preview.name !== preview.pluginId ? theme.muted(` (${pluginId})`) : ""}`,
    );
    if (preview.pluginIds.length > 1 || preview.requestedPluginId !== preview.pluginId) {
      runtime.log(
        `Package owner: ${theme.command(pluginId)}; all entries will be removed: ${terminalText`${preview.pluginIds.join(", ")}`}`,
      );
    }
    runtime.log(terminalText`Will remove: ${labels.length ? labels.join(", ") : "(nothing)"}`);
    if (retainedLabels.length > 0) {
      runtime.log(
        terminalText`Will retain (still referenced or marked to keep its files): ${retainedLabels.join(", ")}`,
      );
    }
    for (const warning of preview.plan.directoryRemoval?.warnings ?? []) {
      runtime.log(theme.warn(terminalText`${warning}`));
    }
    if (preview.mcpOAuthEndpoints.length > 0) {
      runtime.log(
        "Any saved sign-ins for MCP servers removed by this uninstall will also be cleared.",
      );
    }
  };
  const executeLocal = async (
    targetPluginId: string,
    skipPreview: boolean,
    assertCurrent: () => void,
  ) => {
    const result = await uninstallPluginWithPolicy({
      pluginId: targetPluginId,
      keepFiles,
      caller: "cli",
      exactOnly: opts.approvedPluginId !== undefined,
      beforePersistentApply: () => {
        assertCurrent();
        opts.beforePersistentApply?.();
      },
      invalidateRuntimeCache: opts.invalidateRuntimeCache,
      onPreview: async (preview) => {
        if (skipPreview && preview.pluginId !== targetPluginId) {
          throw new Error(`Plugin package owner changed for "${targetPluginId}"; retry uninstall.`);
        }
        if (!skipPreview) {
          await printPreview(preview);
        }
      },
      onWarning: (message) => runtime.log(theme.warn(terminalText`${message}`)),
      onComplete: ({ pluginId, requestedPluginId, pluginIds, removed }) => {
        const subject =
          pluginIds.length > 1 || requestedPluginId !== pluginId
            ? `plugin package "${pluginId}" and entries ${pluginIds.join(", ")}`
            : `plugin "${pluginId}"`;
        runtime.log(
          terminalText`Uninstalled ${subject}. Removed: ${removed.length ? removed.join(", ") : "nothing"}.`,
        );
        runtime.log("Saved for the next Gateway start.");
      },
    });
    if (!result.ok) {
      runtime.error(terminalText`${result.error}`);
      runtime.exit(1);
    }
    return result.ok;
  };
  const execute = async (targetPluginId: string, skipPreview: boolean) => {
    if (gateway) {
      const result = await gateway<{ pluginId: string; removed: string[]; warnings?: string[] }>(
        "plugins.uninstall",
        {
          pluginId: targetPluginId,
          keepFiles,
          ...(opts.approvedPluginId !== undefined ? { exactOnly: true } : {}),
        },
      );
      for (const warning of result.warnings ?? []) {
        runtime.log(theme.warn(terminalText`${warning}`));
      }
      runtime.log(
        terminalText`Uninstalled plugin "${result.pluginId}". Removed: ${result.removed.join(", ") || "nothing"}.`,
      );
      return true;
    }
    return runWithLocalPluginState("uninstall", (assertCurrent) =>
      withPluginLifecycleLease({}, () => executeLocal(targetPluginId, skipPreview, assertCurrent)),
    );
  };
  if (opts.keepConfig) {
    runtime.log(theme.warn("`--keep-config` is deprecated, use `--keep-files`."));
  }
  const [onlyId] = ids;
  if (opts.approvedPluginId !== undefined) {
    if (ids.length !== 1 || !onlyId || onlyId !== opts.approvedPluginId || opts.dryRun) {
      throw new Error("Expected a single approved plugin uninstall target.");
    }
    await execute(onlyId, false);
    return;
  }
  if (ids.length === 1 && onlyId && opts.force && !opts.dryRun && !gateway) {
    await execute(onlyId, false);
    return;
  }
  if (!opts.dryRun) {
    assertConfigWriteAllowedInCurrentMode();
  }
  const previews = new Map<string, PreparedPluginUninstall>();
  for (const pluginId of ids) {
    const prepared = await preparePluginUninstall({ pluginId, keepFiles, caller: "cli" });
    if (!prepared.ok) {
      runtime.error(terminalText`${prepared.error}`);
      runtime.exit(1);
      return;
    }
    if (!previews.has(prepared.value.pluginId)) {
      previews.set(prepared.value.pluginId, prepared.value);
    }
  }
  for (const preview of previews.values()) {
    await printPreview(preview);
    if (opts.dryRun) {
      continue;
    }
    if (!opts.force) {
      let confirmed: boolean;
      try {
        confirmed = await promptYesNo(
          preview.pluginIds.length > 1
            ? terminalText`Uninstall plugin package "${preview.pluginId}" and all entries?`
            : terminalText`Uninstall plugin "${preview.pluginId}"?`,
        );
      } catch (error) {
        if (!(error instanceof PromptInputClosedError)) {
          throw error;
        }
        runtime.error(
          "Error: plugins uninstall requires confirmation input. Re-run in an interactive TTY or pass --force.",
        );
        runtime.exit(1);
        return;
      }
      if (!confirmed) {
        runtime.log("Cancelled.");
        return;
      }
    }
    if (!(await execute(preview.pluginId, true))) {
      return;
    }
  }
  if (opts.dryRun) {
    runtime.log(theme.muted("Dry run, no changes made."));
  }
}
