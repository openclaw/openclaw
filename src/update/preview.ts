import path from "node:path";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { formatGatewayServiceRootRedirect } from "../cli/daemon-cli/shared.js";
import { printResult } from "../cli/update-cli/progress.js";
import { formatSchemaRefusalLines, hasSchemaRefusal } from "../cli/update-cli/schema-preflight.js";
import {
  DEFAULT_PACKAGE_NAME,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "../cli/update-cli/shared.js";
import type { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import { preflightUpdateCommandSchemas } from "../cli/update-cli/update-command-schema.js";
import type { resolveUpdateCommandTarget } from "../cli/update-cli/update-command-target.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import { getScopedDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { readPackageName } from "../infra/package-json.js";
import { checkGlobalPackageUpdateAdmission } from "../infra/package-update-manager-preflight.js";
import { canResolveRegistryVersionForPackageTarget } from "../infra/update-global.js";
import { getUpdateRun } from "../infra/update-run-ledger.js";
import { defaultRuntime } from "../runtime.js";
import { UPDATE_GLOBAL_PERMISSION_REASON } from "../shared/update-outcome.js";
import { VERSION } from "../version.js";
import { gitPinDowngradeRisk, readGitPinInstallation } from "./installation-identity.js";
import { forecastNodeRuntime } from "./node-runtime-preview.js";
import { assertNoLiveSlotSibling } from "./serving-release.js";
import { hasReleaseUpdateOwner, resolvePrefix } from "./store.js";

export async function previewUpdateCommand(params: {
  target: NonNullable<Awaited<ReturnType<typeof resolveUpdateCommandTarget>>>;
  prepared: Pick<
    Awaited<ReturnType<typeof prepareUpdateCommand>>,
    | "shouldRestart"
    | "installKind"
    | "requestedChannel"
    | "controlPlaneUpdateSentinelMeta"
    | "packageActivationNotes"
    | "nodeSecurityWarning"
  >;
  opts: UpdateCommandOptions;
  runId: string;
  invocationCwd?: string;
  updateStepTimeoutMs: number;
  preflight?: NonNullable<Awaited<ReturnType<typeof preflightUpdateCommandSchemas>>>;
  malformedConfig?: ConfigFileSnapshot;
}): Promise<void> {
  const { target, prepared, opts } = params;
  const preflight =
    params.preflight ??
    (await preflightUpdateCommandSchemas({
      ...target,
      shouldRestart: prepared.shouldRestart,
      updateStepTimeoutMs: params.updateStepTimeoutMs,
      invocationCwd: params.invocationCwd,
      packageTargetVersion: target.targetVersion ?? undefined,
      opts,
      malformedConfig: params.malformedConfig,
      expectedForeground:
        prepared.controlPlaneUpdateSentinelMeta?.completionOwner === "gateway-restart" || undefined,
    }));
  if (preflight) {
    preflight.preflightNotes.push(...(prepared.packageActivationNotes ?? []));
    if (prepared.nodeSecurityWarning) {
      preflight.preflightNotes.push(`SECURITY WARNING: ${prepared.nodeSecurityWarning}`);
    }
    if (target.inspectionWarning) {
      preflight.preflightNotes.push(target.inspectionWarning);
    }
    if (
      target.packageInstallTarget &&
      !target.previewFrontend &&
      !target.packageAlreadyCurrent &&
      preflight.preflightFailures.length === 0
    ) {
      const admission = await checkGlobalPackageUpdateAdmission(
        target.packageInstallTarget,
        (await readPackageName(target.packageInstallTarget.packageRoot ?? target.root)) ??
          DEFAULT_PACKAGE_NAME,
      );
      if (admission?.stderrTail) {
        preflight.preflightFailures.push({
          reason:
            admission.name === "package-permissions"
              ? UPDATE_GLOBAL_PERMISSION_REASON
              : admission.name,
          message: admission.stderrTail,
          failureFacts: admission.failureFacts,
        });
        preflight.preflightNotes.push(`Would refuse update: ${admission.stderrTail}`);
      }
    }
    const env = opts.run?.env ?? process.env;
    if (!target.packageAlreadyCurrent && (await hasReleaseUpdateOwner(env))) {
      await assertNoLiveSlotSibling(path.join(resolvePrefix(env), "openclaw"), env).catch(
        (error: unknown) => {
          if (!(error instanceof UpdatePreMutationError)) {
            throw error;
          }
          const { reason, message, failureFacts } = error;
          preflight.preflightFailures.push({ reason, message, failureFacts });
          preflight.preflightNotes.push(`Would refuse update: ${message}`);
        },
      );
    }
    const mode = target.mode;

    const currentRelease = target.previewFrontend && target.packageAlreadyCurrent;
    const actions: string[] = [];
    if (prepared.requestedChannel && prepared.requestedChannel !== target.storedChannel) {
      actions.push(`Persist update.channel=${prepared.requestedChannel} in config`);
    }
    if (target.switchToGit) {
      actions.push("Switch install mode from package to git checkout (dev channel)");
    } else if (target.switchToPackage) {
      actions.push(
        `Switch from Git to a separate package release (${target.packageInstallSpec ?? target.tag})`,
      );
    } else if (target.updateInstallKind === "git") {
      actions.push(
        preflight.gitPin
          ? `Select Git ${opts.sha ? "commit" : "release"} ${preflight.gitPin}`
          : `Run git update flow on channel ${target.channel} (fetch/rebase/build/doctor)`,
      );
    } else if (currentRelease) {
      actions.push(
        `Core ${target.currentVersion} is already current; check for plugin updates on the serving release`,
      );
    } else if (target.previewFrontend) {
      actions.push(
        `Prepare package release ${target.packageInstallSpec ?? target.tag} beside the serving release`,
      );
    } else if (target.packageAlreadyCurrent) {
      actions.push(
        `Refresh package install with spec ${target.packageInstallSpec ?? target.tag}; current version already matches ${target.targetVersion}`,
      );
    } else {
      actions.push(
        `Run global package manager update with spec ${target.packageInstallSpec ?? target.tag}`,
      );
    }
    if (!currentRelease) {
      actions.push(
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
      );
    }
    const restartAction = currentRelease
      ? "Restart the running Gateway only if plugins change"
      : "Restart gateway service and run doctor checks";
    actions.push(
      prepared.shouldRestart ? restartAction : "Skip restart (because --no-restart is set)",
    );

    const notes: string[] = [...(preflight.preflightNotes ?? [])];
    if (opts.tag && target.updateInstallKind === "git" && !preflight.gitPin) {
      notes.push("Git updates use --tag only with an exact release version.");
    }
    if (target.fallbackToLatest) {
      notes.push("Beta channel resolves to latest for this run (fallback).");
    }
    if (target.managedServiceRoot) {
      actions.push(
        `Rebind the managed Gateway from ${target.managedServiceRoot} to ${target.root} after verification.`,
      );
    }
    if (target.managedServiceRootRedirect) {
      notes.push(formatGatewayServiceRootRedirect(target.managedServiceRootRedirect));
    }
    if (target.explicitTag && !canResolveRegistryVersionForPackageTarget(target.tag)) {
      notes.push("Non-registry package specs skip npm version lookup and downgrade previews.");
    }
    if (hasSchemaRefusal(preflight.packageSchemaPreflight)) {
      notes.push(...formatSchemaRefusalLines(preflight.packageSchemaPreflight, true));
    }
    if (target.updateInstallKind === "git") {
      notes.push(
        "Git preview does not execute target scripts or select a build-tested development fallback. The real update repeats database admission before executing each update.",
      );
    }

    const canReadHistory = !params.malformedConfig && Boolean(getScopedDatabaseEngineSelection());
    const run = canReadHistory ? getUpdateRun(params.runId, { env: opts.run?.env }) : undefined;
    const serving = preflight.gitPin
      ? await readGitPinInstallation(target.root, opts.run?.env)
      : null;
    const currentVersion = preflight.gitPin
      ? serving
        ? serving.version
        : VERSION
      : (run?.before?.version ?? target.currentVersion);
    const targetVersion = preflight.gitPin
      ? (preflight.releaseVersion ?? null)
      : target.targetVersion;
    const targetVersionReason = targetVersion
      ? undefined
      : target.updateInstallKind === "git"
        ? "Git dry-runs do not select a build-tested target version."
        : canResolveRegistryVersionForPackageTarget(target.packageInstallSpec ?? target.tag)
          ? "The package target version could not be resolved."
          : "The package artifact is not staged during a dry-run.";
    const nodeRuntime =
      target.explicitTag && target.updateInstallKind === "package" && !target.switchToPackage
        ? params.malformedConfig
          ? {
              version: null,
              source: "unknown",
              reason: "The configuration could not be read; the node runtime was not inspected.",
            }
          : await forecastNodeRuntime({
              root: target.root,
              targetVersion,
              env,
              timeoutMs: params.updateStepTimeoutMs,
            })
        : undefined;
    const preview = {
      runId: params.runId,
      run,
      dryRun: true,
      root: target.root,
      installKind: prepared.installKind,
      mode,
      updateInstallKind: target.updateInstallKind,
      switchToGit: target.switchToGit,
      switchToPackage: target.switchToPackage,
      restart: prepared.shouldRestart,
      requestedChannel: prepared.requestedChannel,
      storedChannel: target.storedChannel,
      effectiveChannel: target.channel,
      tag: target.packageInstallSpec ?? target.tag,
      currentVersion,
      targetVersion,
      ...(nodeRuntime ? { nodeRuntime } : {}),
      ...(targetVersionReason ? { targetVersionReason } : {}),
      downgradeRisk: preflight.gitPin
        ? gitPinDowngradeRisk(currentVersion, preflight.releaseVersion)
        : target.downgradeRisk,
      actions,
      notes,
      ...(preflight.preflightFailures?.length ? { failures: preflight.preflightFailures } : {}),
    };
    if (opts.json) {
      defaultRuntime.writeJson(preview);
    } else {
      defaultRuntime.log(theme.heading("Update dry-run"));
      defaultRuntime.log(theme.muted("No changes were applied."));
      defaultRuntime.log("");
      defaultRuntime.log(`  Root: ${theme.muted(preview.root)}`);
      defaultRuntime.log(`  Install kind: ${theme.muted(preview.installKind)}`);
      defaultRuntime.log(`  Mode: ${theme.muted(preview.mode)}`);
      defaultRuntime.log(`  Channel: ${theme.muted(preview.effectiveChannel)}`);
      defaultRuntime.log(`  Tag/spec: ${theme.muted(preview.tag)}`);
      if (preflight.gitPin && !preview.currentVersion) {
        defaultRuntime.log("  Current version: unknown");
      } else if (preview.currentVersion) {
        defaultRuntime.log(`  Current version: ${theme.muted(preview.currentVersion)}`);
      }
      if (preview.targetVersion) {
        defaultRuntime.log(`  Target version: ${theme.muted(preview.targetVersion)}`);
      } else if (preview.targetVersionReason) {
        defaultRuntime.log(`  Target version: unresolved (${preview.targetVersionReason})`);
      }
      if (preview.nodeRuntime) {
        const forecast = preview.nodeRuntime;
        defaultRuntime.log(
          `  Next node runtime: ${forecast.version ?? "unknown"} (${forecast.source})`,
        );
        defaultRuntime.log(`  ${forecast.reason}`);
      }
      if (preview.downgradeRisk === null) {
        defaultRuntime.log(
          theme.warn(
            "  Downgrade risk is unknown. Confirmation is required if the versions cannot be compared.",
          ),
        );
      } else if (preview.downgradeRisk) {
        defaultRuntime.log(theme.warn("  Downgrade confirmation would be required in a real run."));
      }

      const printSection = (heading: string, lines: string[], format = (line: string) => line) => {
        defaultRuntime.log("");
        defaultRuntime.log(theme.heading(heading));
        for (const line of lines) {
          defaultRuntime.log(`  - ${format(line)}`);
        }
      };
      printSection("Planned actions:", preview.actions);
      if (preview.notes.length > 0) {
        printSection("Notes:", preview.notes, theme.muted);
      }
      await printResult(
        {
          runId: params.runId,
          status: "skipped",
          mode,
          reason: "dry-run",
          steps: [],
          durationMs: 0,
        },
        opts,
        {
          record: run,
          ...(!canReadHistory ? { readHistory: false } : {}),
        },
      );
    }
  }
}
