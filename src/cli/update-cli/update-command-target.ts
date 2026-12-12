import path from "node:path";
import { withNodeRuntimePath } from "../../../node-runtime-env.mjs";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import type { ConfigFileSnapshot } from "../../config/types.openclaw.js";
import { isBunRuntime } from "../../daemon/runtime-binary.js";
import { describePackageStagingShortfall } from "../../infra/disk-space.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { compareSemverStrings, isExactRegistryVersion } from "../../infra/npm-registry-spec.js";
import { SqliteReadOnlyInspectionContentionError } from "../../infra/sqlite-readonly-worker-protocol.js";
import {
  channelToNpmTag,
  DEFAULT_GIT_CHANNEL,
  resolveEffectiveUpdateChannel,
} from "../../infra/update-channels.js";
import { fetchNpmPackageTargetStatus } from "../../infra/update-check-package-target.js";
import {
  resolveUpdateInstallIdentity,
  requireGitUpdateIdentity,
  resolveExtendedStablePackage,
  resolveNpmChannelTag,
} from "../../infra/update-check.js";
import { readDevUpdateTarget } from "../../infra/update-dev-target.js";
import { resolveGitReleaseCheckout } from "../../infra/update-git-metadata.js";
import {
  canResolveRegistryVersionForPackageTarget,
  createGlobalInstallEnv,
  isMainPackageTarget,
  isPackageTargetAlreadyCurrent,
  resolveGlobalInstallSpec,
  resolveGlobalInstallTarget,
  resolveNpmLifecyclePolicyGate,
  type ResolvedGlobalInstallTarget,
} from "../../infra/update-global.js";
import { resolveServingNpmFrontend } from "../../infra/update-npm-frontend.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import { isFailedUpdateStep, updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import { describeUnsupportedGit } from "../../infra/update-runner-git-commands.js";
import {
  describeUpdateInstallRoot,
  resolveUnmanagedUpdateInstallReason,
  resolveUpdateInstallSurface,
} from "../../infra/update-runner-install-surface.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { createSystemPackageOwnershipInspection } from "../../infra/update-system-package-ownership.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import { readUpdateChannelContext } from "../../update/channel-context.js";
import {
  readGitUpdateInstallation,
  resolveServingBuild,
} from "../../update/installation-identity.js";
import {
  assertServingReleaseSettled,
  captureServingRelease,
} from "../../update/serving-release.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import { resolveGitReleaseTag } from "../../update/target.js";
import { VERSION } from "../../version.js";
import { formatGatewayServiceRootRedirect } from "../daemon-cli/shared.js";
import {
  DEFAULT_PACKAGE_NAME,
  assertGlobalUpdateOwner,
  normalizeTag,
  readPackageName,
  readPackageVersion,
  resolveGlobalManager,
  resolveNodeRunner,
  resolveTargetVersion,
  UpdatePreMutationError,
  usesCandidateUpdateAdmission,
  type UpdateCommandOptions,
} from "./shared.js";
import { reportPreMutationUpdateResult } from "./update-command-admission-report.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";
import { readUpdateChannelConfig } from "./update-command-config.js";
import type { UpdateCommandExecutor } from "./update-command-executor.js";
import { admitUpdatePackageRoot } from "./update-command-package-activation.js";
import { inspectNpmGlobalDestination } from "./update-command-package-destination.js";
import { UnreportedUpdateAdmissionOutcome, type RefuseUpdate } from "./update-command-result.js";
import { recordUpdateCommandTarget, type prepareUpdateCommand } from "./update-command-run.js";
import { resolvePackageRuntimePreflight } from "./update-command-runtime-preflight.js";
import type { ManagedServiceRootRedirect } from "./update-command-service-context-types.js";
import {
  logManagedServicePackageUpdatePlan,
  resolveManagedServicePackageUpdatePlan,
} from "./update-command-service-plan.js";
import type { UpdateCommandRecoveryState } from "./update-command-service.js";
import { checkUpdateTargetSnapshotSpace } from "./update-command-target-space.js";

export async function resolveUpdateCommandTarget(
  opts: UpdateCommandOptions,
  recoveryState: UpdateCommandRecoveryState,
  invocationCwd: string | undefined,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareUpdateCommand>>>,
  executor: UpdateCommandExecutor,
  updateStepTimeoutMs: number,
  malformedConfig?: ConfigFileSnapshot,
) {
  let preparingTarget = true;
  try {
    return await withCommandProcessScope(async () => {
      const {
        discoveredRoot,
        installKind,
        requestedChannel,
        controlPlaneUpdateSentinelMeta,
        timeoutMs,
      } = prepared;
      // Initialization and confirmations can outlive the earlier admission snapshot.
      const pkgOwnership = createSystemPackageOwnershipInspection(updateStepTimeoutMs);
      await pkgOwnership.assertUnowned(discoveredRoot);
      let { devTarget, servicePlan: managedServicePlan } = prepared;
      let root = prepared.servicePlan?.rootRedirect?.root ?? discoveredRoot;
      let updateInstallKind = installKind;
      let managedServiceRoot = prepared.servicePlan?.serviceRoot;
      let packageManager: ResolvedGlobalInstallTarget["manager"] | undefined;
      const preflightSteps: UpdateStepResult[] = [];
      const reportOptions = { opts, malformedPreview: Boolean(malformedConfig) };
      const warn = (message: string) =>
        opts.json
          ? defaultRuntime.error(`Warning: ${message}`)
          : defaultRuntime.log(theme.warn(message));
      const recordPreflightStep = (result: UpdateStepResult) => {
        if (!opts.run) {
          preflightSteps.push(result);
          return;
        }
        for (const step of updateRunStepsFromResultStep(result)) {
          recordUpdateCommandTarget(opts.run, { step });
        }
      };
      const recordNodeSecurityWarning = (warning: string) => {
        recordPreflightStep({
          name: "node-security-patch",
          command: "inspect Node.js security patch level",
          cwd: root,
          durationMs: 0,
          exitCode: 0,
          warnings: [warning],
        });
      };
      if (prepared.nodeSecurityWarning) {
        recordNodeSecurityWarning(prepared.nodeSecurityWarning);
      }
      prepared.packageActivationSteps?.forEach(recordPreflightStep);
      const resolveMode = async (): Promise<UpdateRunResult["mode"]> => {
        if (malformedConfig) {
          return updateInstallKind === "git" ? "git" : "unknown";
        }
        // Policy/config refusals can precede target preparation. Inspect their owner too.
        return updateInstallKind === "git"
          ? "git"
          : packageManager ||
              (
                await resolveUpdateInstallSurface({
                  root,
                  installKind,
                  timeoutMs: updateStepTimeoutMs,
                  runCommand: runCommandWithTimeout,
                })
              ).mode;
      };
      const refuseUpdate: RefuseUpdate = async (reason, message, failureFacts, recoverySteps) => {
        const report = {
          root,
          serviceRoot: managedServiceRoot,
          installKind: updateInstallKind,
          // Config failures refuse before manager probes; retain the known install kind.
          mode:
            reason === "invalid-config" || reason === "config-read-failed"
              ? packageManager
              : await resolveMode(),
          reason,
          message,
          failureFacts,
          recoverySteps,
          ...(preflightSteps.length
            ? {
                stepResult: {
                  steps: preflightSteps,
                  failedStep: preflightSteps.findLast(isFailedUpdateStep),
                },
              }
            : {}),
          ...reportOptions,
          controlPlaneUpdateSentinelMeta,
        };
        if (preparingTarget || (!opts.run && !opts.dryRun)) {
          throw new UnreportedUpdateAdmissionOutcome(report);
        }
        return await reportPreMutationUpdateResult(report);
      };

      if (installKind === "unknown") {
        const servicePlan = await resolveManagedServicePackageUpdatePlan({ root, pkgOwnership });
        const failure = createUpdatePreflightFailure(
          "installation-unclassified",
          `${await describeUpdateInstallRoot(root)} Service unit target: ${servicePlan.serviceUnitTarget ?? "not inspected"}.`,
        );
        throw new UnreportedUpdateAdmissionOutcome(
          {
            root,
            serviceRoot: servicePlan.serviceRoot,
            installKind,
            mode: "unknown",
            ...reportOptions,
            controlPlaneUpdateSentinelMeta,
            reason: resolveUnmanagedUpdateInstallReason(),
            ...failure,
          },
          { exitCode: 0 },
        );
      }

      recordUpdateCommandTarget(opts.run, {
        step: { step: "installation-inspection", status: "in_progress" },
      });
      if (requestedChannel === "extended-stable" && installKind === "git") {
        await refuseUpdate("unsupported_git_channel");
        return undefined;
      }

      const readChannelConfig = () =>
        malformedConfig
          ? Promise.resolve({
              configSnapshot: malformedConfig,
              configReadFailure: undefined,
              legacyConfigPlan: undefined,
              storedChannel: null,
            })
          : readUpdateChannelConfig(Boolean(opts.channel), {
              tolerateReadFailure: usesCandidateUpdateAdmission(opts, installKind),
              dryRun: opts.dryRun,
            });
      let channelConfig: Awaited<ReturnType<typeof readUpdateChannelConfig>>;
      let inspectionWarning: string | undefined;
      try {
        channelConfig = await readChannelConfig();
      } catch (error) {
        if (!(error instanceof SqliteReadOnlyInspectionContentionError)) {
          throw error;
        }
        channelConfig = await readChannelConfig();
        inspectionWarning = `Read-only SQLite inspection recovered after temporary contention; continuing the update. ${formatErrorMessage(error)}`;
        recordUpdateCommandTarget(opts.run, {
          step: {
            step: "warning:installation-inspection",
            status: "completed",
            detail: inspectionWarning,
          },
        });
        defaultRuntime.error(`Warning: ${inspectionWarning}`);
      }
      const { configSnapshot, configReadFailure, legacyConfigPlan, storedChannel } = channelConfig;

      const channelNeedsConfigRepair =
        opts.channel && !malformedConfig && !configSnapshot.valid && !legacyConfigPlan;
      if (channelNeedsConfigRepair && !usesCandidateUpdateAdmission(opts, installKind)) {
        const failure = createUpdateConfigFailure(configSnapshot, configReadFailure);
        await refuseUpdate(failure.reason, failure.message, failure.failureFacts);
        return undefined;
      }

      const switchToPackage =
        requestedChannel !== null && requestedChannel !== "dev" && installKind === "git";
      let gitUpdateInstallation: Awaited<ReturnType<typeof readGitUpdateInstallation>>;
      let selectedGitVersion: string | undefined;
      let servingGitSha: string | null | undefined;
      let pendingGitTrial = false;
      if (opts.dryRun && installKind === "git" && !switchToPackage && !opts.sourceUpdate) {
        const prefix = resolvePrefix();
        const trial = await readTrial(prefix);
        assertServingReleaseSettled(trial);
        pendingGitTrial = trial?.phase === "pending";
        const serving = await captureServingRelease({
          runningRoot: root,
          runningVersion: VERSION,
          prefix,
          trial: trial?.phase === "pending" ? null : trial,
          env: opts.run?.env ?? process.env,
        });
        const context = await readUpdateChannelContext({
          root,
          admittedInstallKind: installKind,
          fallback: { root: serving.root, version: serving.version },
          timeoutMs: updateStepTimeoutMs,
          env: opts.run?.env,
        });
        gitUpdateInstallation = context.installation ?? {
          root: context.root,
          version: context.currentVersion,
        };
        selectedGitVersion = serving.selection ? serving.version : undefined;
        servingGitSha = resolveServingBuild(context.installation, {
          selection: serving.selection
            ? {
                root: serving.root,
                version: serving.version,
                sha: serving.sha,
                buildId: serving.selection.capture.release.build,
              }
            : undefined,
          loadedSha: serving.sha,
        }).sha;
      }
      const inferredIdentity =
        !opts.sourceUpdate && requestedChannel === null && !storedChannel && installKind === "git"
          ? await resolveUpdateInstallIdentity({
              root: gitUpdateInstallation?.root ?? discoveredRoot,
              timeoutMs: updateStepTimeoutMs,
            })
          : undefined;
      const channel =
        (opts.sourceUpdate ? DEFAULT_GIT_CHANNEL : requestedChannel) ??
        storedChannel ??
        resolveEffectiveUpdateChannel({
          currentVersion: gitUpdateInstallation ? gitUpdateInstallation.version : VERSION,
          ...(installKind === "git"
            ? { gitTarget: { sha: opts.sha, tag: resolveGitReleaseTag(opts) } }
            : {}),
          installKind,
          git: inferredIdentity ? requireGitUpdateIdentity(inferredIdentity) : undefined,
        }).channel;
      if (channel === "extended-stable" && installKind === "git") {
        await refuseUpdate("unsupported_git_channel");
        return undefined;
      }
      // An effective dev channel (stored or explicit) selects the git flow — the
      // documented dev contract is a git checkout. Exception: --tag is a one-run
      // package-target override, so it keeps a stored-dev package install on the
      // package path; only an explicitly requested dev channel outranks it.
      const explicitTag = normalizeTag(opts.tag);
      const switchToGit =
        installKind !== "git" &&
        (requestedChannel === "dev" || (channel === "dev" && explicitTag === null));
      updateInstallKind = switchToGit ? "git" : switchToPackage ? "package" : installKind;
      if (updateInstallKind !== "package") {
        root = gitUpdateInstallation?.root ?? discoveredRoot;
        if (gitUpdateInstallation) {
          // Preparation selects from the common checkout, independently of the serving worktree.
          root = await resolveGitReleaseCheckout(root, discoveredRoot, updateStepTimeoutMs);
        }
        managedServiceRoot = undefined;
      }
      if (updateInstallKind !== "package" && configReadFailure) {
        throw configReadFailure;
      }
      if (
        channelNeedsConfigRepair &&
        updateInstallKind !== "package" &&
        usesCandidateUpdateAdmission(opts, installKind)
      ) {
        const failure = createUpdateConfigFailure(configSnapshot, configReadFailure);
        await refuseUpdate(failure.reason, failure.message, failure.failureFacts);
        return undefined;
      }
      if (channel === "dev" && requestedChannel !== "dev" && !opts.sourceUpdate) {
        try {
          devTarget ??= readDevUpdateTarget();
        } catch (error) {
          await refuseUpdate("invalid-dev-target", formatErrorMessage(error));
          return undefined;
        }
      }

      if (updateInstallKind === "git" && !opts.dryRun) {
        const unsupportedGit = await describeUnsupportedGit(runCommandWithTimeout, {
          cwd: root,
          timeoutMs: updateStepTimeoutMs,
        });
        if (unsupportedGit) {
          await refuseUpdate("git-version-unsupported", unsupportedGit);
          return undefined;
        }
      }

      const unsupportedMain = updateInstallKind === "package" && isMainPackageTarget(explicitTag);
      if (unsupportedMain) {
        await refuseUpdate(
          "unsupported-package-target",
          "`--tag main` cannot update a package install. Run `openclaw update --channel dev` to switch to the supported Git checkout and build flow.",
        );
        return undefined;
      }
      let tag = explicitTag ?? channelToNpmTag(channel);
      let targetVersion: string | null = null;
      let downgradeRisk = false;
      let fallbackToLatest = false;
      let packageInstallSpec: string | null = null;
      let previewFrontend: string | undefined;
      let packageInstallEnv: NodeJS.ProcessEnv | undefined;
      let packageInstallTarget: ResolvedGlobalInstallTarget | undefined;
      let installedPackageName: string;
      let packageAlreadyCurrent = false;
      let packageTargetSchemaVersions: OpenClawSchemaVersions | undefined;
      let packageRuntimeTarget: Parameters<typeof resolvePackageRuntimePreflight>[0]["target"];
      let packageUnpackedSize: number | undefined;
      let managedServiceRootRedirect: ManagedServiceRootRedirect | null = null;
      let managedServiceNodeRunner: string | undefined;
      let packageUpdateNodeRunner: string | undefined;

      if (updateInstallKind === "package" && !switchToPackage) {
        managedServicePlan ??= await resolveManagedServicePackageUpdatePlan({
          root,
          pkgOwnership,
          rebind: prepared.shouldRestart,
        });
        await pkgOwnership.assertUnowned(managedServicePlan.rootRedirect?.root ?? root);
        managedServiceRootRedirect = managedServicePlan.rootRedirect;
        managedServiceRoot = managedServicePlan.serviceRoot;
        managedServiceNodeRunner = managedServicePlan.nodeRunner;
        root = managedServiceRootRedirect?.root ?? discoveredRoot;
        if (managedServiceRootRedirect) {
          warn(formatGatewayServiceRootRedirect(managedServiceRootRedirect));
        }
        if (!opts.json) {
          logManagedServicePackageUpdatePlan(managedServicePlan);
        }
        packageUpdateNodeRunner =
          managedServiceRoot && !process.versions.bun
            ? resolveNodeRunner()
            : managedServiceNodeRunner;
      }

      // Read-only native/root admission is complete. Own interruption settlement
      // before metadata can block, but defer mutable housekeeping until target admission.
      if (updateInstallKind === "package" && !switchToPackage && !opts.dryRun) {
        await admitUpdatePackageRoot(executor, root, managedServiceRoot, opts.run);
      }

      const currentVersion = gitUpdateInstallation
        ? gitUpdateInstallation.version
        : await readPackageVersion(root);
      if (updateInstallKind === "package") {
        recoveryState.triageTarget.root = root;
        recoveryState.triageTarget.nodeRunner = packageUpdateNodeRunner;
        installedPackageName = (await readPackageName(root)) ?? DEFAULT_PACKAGE_NAME;
        if (opts.dryRun && !malformedConfig && installKind === "package") {
          previewFrontend = await resolveServingNpmFrontend(
            root,
            updateStepTimeoutMs,
            runCommandWithTimeout,
          );
        }
        const ownerRoot = previewFrontend ?? root;
        const manager = switchToPackage
          ? "npm"
          : await (malformedConfig ? assertGlobalUpdateOwner : resolveGlobalManager)({
              root: ownerRoot,
              installKind,
              timeoutMs: updateStepTimeoutMs,
              pkgOwnership,
              serviceUnitTarget: managedServicePlan?.serviceUnitTarget,
            }).catch(async (error: unknown) => {
              if (
                hasCommandProcessCleanupError(error) ||
                !(error instanceof UpdatePreMutationError)
              ) {
                throw error;
              }
              const report = {
                root,
                before: { version: currentVersion },
                serviceRoot: managedServiceRoot,
                installKind,
                reason: error.reason,
                message: error.message,
                failureFacts: error.failureFacts,
                ...reportOptions,
                controlPlaneUpdateSentinelMeta,
              };
              throw new UnreportedUpdateAdmissionOutcome(
                report,
                error.reason === "git-version-unsupported" ? undefined : { exitCode: 0 },
              );
            });
        if (manager) {
          packageManager = manager;
          recordUpdateCommandTarget(opts.run, {
            target: { kind: updateInstallKind, tag, installationMethod: `${manager}-global` },
          });
          if (!switchToPackage) {
            packageInstallTarget = await resolveGlobalInstallTarget({
              manager:
                manager === "bun" &&
                packageUpdateNodeRunner &&
                isBunRuntime(packageUpdateNodeRunner)
                  ? { manager, command: packageUpdateNodeRunner }
                  : manager,
              runCommand: runCommandWithTimeout,
              timeoutMs: updateStepTimeoutMs,
              pkgRoot: ownerRoot,
              honorPackageRoot:
                managedServiceRootRedirect !== null ||
                managedServiceRoot !== undefined ||
                managedServiceNodeRunner !== undefined,
              packageName: installedPackageName,
              pkgOwnership,
            });
            packageInstallEnv = await createGlobalInstallEnv(undefined, packageInstallTarget);
            if (packageUpdateNodeRunner) {
              // Candidate staging runs npm lifecycle scripts before the runtime preflight rebinds PATH.
              packageInstallEnv = withNodeRuntimePath(packageInstallEnv, packageUpdateNodeRunner);
            }
            if (packageInstallTarget.manager === "npm" && !previewFrontend) {
              const destination = await inspectNpmGlobalDestination(
                root,
                packageInstallTarget,
                opts,
              );
              if (destination.kind !== "owned" && destination.kind !== "empty") {
                await refuseUpdate(
                  destination.reason,
                  destination.message,
                  destination.failureFacts,
                );
                return undefined;
              }
              if (destination.kind === "owned" && destination.interruptedLink) {
                warn(
                  `${opts.dryRun ? "Would restore" : "Restored"} the npm package link an interrupted update left at ${destination.interruptedLink}.`,
                );
              }
              if (destination.kind === "owned" && destination.releaseBoundService) {
                warn(destination.releaseBoundService.warning);
                packageInstallTarget = destination.releaseBoundService.installTarget;
              }
            }
            const npmLifecycleGate = resolveNpmLifecyclePolicyGate(packageInstallTarget);
            if (npmLifecycleGate.error) {
              await refuseUpdate("npm lifecycle policy preflight", npmLifecycleGate.error);
              return undefined;
            }
          }
          recordUpdateCommandTarget(opts.run, {
            step: { step: "installation-inspection", status: "completed", endedAtMs: Date.now() },
          });
          recordUpdateCommandTarget(opts.run, {
            target: { kind: updateInstallKind, tag },
            step: { step: "target-resolution", status: "in_progress", startedAtMs: Date.now() },
          });
          const npmMetadataOptions = {
            command:
              packageInstallTarget?.manager === "npm" ? packageInstallTarget.command : undefined,
            cwd: invocationCwd,
            env: packageInstallEnv,
          };
          const packageSpec = (targetTag: string) =>
            resolveGlobalInstallSpec({
              packageName: DEFAULT_PACKAGE_NAME,
              tag: targetTag,
              env: packageInstallEnv,
            });
          let targetMetadata: Awaited<ReturnType<typeof fetchNpmPackageTargetStatus>> | undefined;
          if (channel === "extended-stable" && !explicitTag) {
            const extendedStable = await resolveExtendedStablePackage({
              installKind: updateInstallKind,
              timeoutMs,
              packageName: installedPackageName,
            });
            if (extendedStable.status === "failed") {
              await refuseUpdate(extendedStable.reason);
              return undefined;
            }
            targetVersion = extendedStable.version;
            tag = extendedStable.version;
            packageInstallSpec = extendedStable.packageSpec;
          } else if (explicitTag) {
            const resolved = await resolveTargetVersion(tag, timeoutMs, {
              spec: packageSpec(tag),
              ...npmMetadataOptions,
            });
            targetVersion = resolved.version;
            targetMetadata = resolved.metadata;
          } else {
            const resolved = await resolveNpmChannelTag({
              channel,
              timeoutMs,
              ...npmMetadataOptions,
            });
            tag = resolved.tag;
            fallbackToLatest = channel === "beta" && resolved.tag === "latest";
            targetVersion = resolved.version;
            targetMetadata = resolved.metadata;
          }
          const cmp =
            currentVersion && targetVersion
              ? compareSemverStrings(currentVersion, targetVersion)
              : null;
          packageInstallSpec ??= packageSpec(tag);
          packageAlreadyCurrent =
            !managedServiceRoot &&
            !switchToPackage &&
            isPackageTargetAlreadyCurrent({
              currentVersion,
              targetVersion,
              target: packageInstallSpec,
            });
          downgradeRisk =
            canResolveRegistryVersionForPackageTarget(tag) &&
            !fallbackToLatest &&
            currentVersion != null &&
            (targetVersion == null ? tag !== "latest" : cmp != null && cmp > 0);
          if (targetVersion) {
            if (
              canResolveRegistryVersionForPackageTarget(packageInstallSpec) &&
              !isExactRegistryVersion(targetVersion)
            ) {
              const failure = createUpdatePreflightFailure(
                "target-version-resolution",
                `The package registry returned an invalid version: ${targetVersion}. Try again later, or report this response to the registry operator.`,
              );
              await refuseUpdate(
                "target-metadata-preflight",
                failure.message,
                failure.failureFacts,
              );
              return undefined;
            }
            // A package-spec override may select a different artifact or a mutable tag.
            if (packageSpec(targetVersion) !== `${DEFAULT_PACKAGE_NAME}@${targetVersion}`) {
              targetMetadata = undefined;
            }
            targetMetadata ??= await fetchNpmPackageTargetStatus({
              target: targetVersion,
              timeoutMs,
              spec: packageSpec(targetVersion),
              ...npmMetadataOptions,
            });
            if (targetMetadata.error || targetMetadata.version !== targetVersion) {
              const failure = createUpdatePreflightFailure(
                targetMetadata.error && !targetMetadata.versionMissing
                  ? "target-registry-metadata"
                  : "target-version-resolution",
                `Could not inspect exact package target openclaw@${targetVersion}: ${targetMetadata.error ?? `registry returned version ${targetMetadata.version ?? "unknown"}`}.`,
              );
              await refuseUpdate(
                "target-metadata-preflight",
                failure.message,
                failure.failureFacts,
              );
              return undefined;
            }
            packageTargetSchemaVersions = targetMetadata.schemaVersions;
            packageUnpackedSize = targetMetadata.unpackedSize;
            // Keep the selected version and its metadata together when a dist-tag moves.
            packageRuntimeTarget = {
              version: targetVersion,
              nodeEngine: targetMetadata.nodeEngine,
            };
            // Always install the exact inspected version: a dist-tag can move between
            // this lookup and the install, and an uninspected version would bypass
            // the schema and runtime decisions made here. Missing schema metadata
            // only means the schema preflight cannot run (legacy target).
            if (canResolveRegistryVersionForPackageTarget(tag)) {
              packageInstallSpec = packageSpec(targetVersion);
            }
          }
        }
      }

      recordUpdateCommandTarget(opts.run, {
        target: {
          kind: updateInstallKind,
          tag,
          ...(targetVersion ? { version: targetVersion } : {}),
          ...(updateInstallKind === "git" ? { installationMethod: "git-checkout" } : {}),
        },
        step: {
          step: updateInstallKind === "git" ? "installation-inspection" : "target-resolution",
          status: "completed",
          endedAtMs: Date.now(),
        },
      });
      if (
        updateInstallKind === "package" &&
        !opts.dryRun &&
        !packageAlreadyCurrent &&
        canResolveRegistryVersionForPackageTarget(packageInstallSpec ?? tag) &&
        packageRuntimeTarget?.nodeEngine
      ) {
        // Candidate admission can stage before the activation runtime check.
        const runtime = await resolvePackageRuntimePreflight({
          engineOnly: true,
          channel,
          requestedChannel,
          target: packageRuntimeTarget,
          root,
          nodeRunner: managedServiceNodeRunner ?? packageUpdateNodeRunner,
          service: managedServicePlan?.service,
          shouldRestart: prepared.shouldRestart,
          runtimeRecovery: opts.runtimeRecoveryEnv ? { env: opts.runtimeRecoveryEnv } : undefined,
          timeoutMs: updateStepTimeoutMs,
        });
        if (!runtime.ok) {
          await refuseUpdate(
            "preflight-node-runtime-incompatible",
            runtime.error,
            runtime.failureFacts,
            runtime.recoverySteps,
          );
          return undefined;
        }
        packageUpdateNodeRunner = runtime.value.nodeRunner ?? packageUpdateNodeRunner;
        if (packageInstallEnv && packageUpdateNodeRunner) {
          packageInstallEnv = withNodeRuntimePath(packageInstallEnv, packageUpdateNodeRunner);
        }
        const warning = runtime.value.nodeSecurityWarning;
        if (warning && warning !== prepared.nodeSecurityWarning) {
          warn(`SECURITY WARNING: ${warning}`);
          recordNodeSecurityWarning(warning);
        }
      }

      const refusedSnapshot = await checkUpdateTargetSnapshotSpace({
        opts,
        updateInstallKind,
        packageAlreadyCurrent,
        sourceReadable:
          !usesCandidateUpdateAdmission(opts, installKind) ||
          (configSnapshot.valid && !configReadFailure),
        legacyConfigPlan,
        root,
        packageInstallTarget,
        packageInstallEnv,
        recordPreflightStep,
        warn,
      });
      if (refusedSnapshot) {
        await refuseUpdate(
          "snapshot-capacity-insufficient",
          refusedSnapshot.stderrTail ?? undefined,
        );
        return undefined;
      }

      // Only package targets read dist.unpackedSize; registries without it skip this check.
      if (!opts.dryRun && !packageAlreadyCurrent && packageUnpackedSize) {
        const diskShortfall = describePackageStagingShortfall(
          packageInstallTarget?.packageRoot ? path.dirname(packageInstallTarget.packageRoot) : root,
          packageUnpackedSize,
        );
        if (diskShortfall) {
          await refuseUpdate("preflight-insufficient-space", diskShortfall);
          return undefined;
        }
      }

      return {
        root,
        ...(previewFrontend ? { previewFrontend } : {}),
        ...(inspectionWarning ? { inspectionWarning } : {}),
        ...(preflightSteps.length ? { preflightSteps } : {}),
        mode: await resolveMode(),
        updateInstallKind,
        refuseUpdate,
        configSnapshot,
        configReadFailure,
        legacyConfigPlan,
        storedChannel,
        requestedChannel,
        channel,
        explicitTag,
        switchToGit,
        switchToPackage,
        tag,
        currentVersion,
        targetVersion,
        downgradeRisk,
        fallbackToLatest,
        packageInstallSpec,
        packageInstallEnv,
        packageInstallTarget,
        packageAlreadyCurrent,
        packageTargetSchemaVersions,
        packageRuntimeTarget,
        managedServiceRootRedirect,
        managedServiceRoot,
        managedServiceNodeRunner,
        packageUpdateNodeRunner,
        devTarget,
        ...(gitUpdateInstallation ? { gitUpdateInstallation } : {}),
        ...(selectedGitVersion ? { selectedGitVersion } : {}),
        ...(servingGitSha === undefined ? {} : { servingGitSha }),
        ...(pendingGitTrial ? { pendingGitTrial: true as const } : {}),
      };
    });
  } catch (error) {
    if (
      !hasCommandProcessCleanupError(error) &&
      error instanceof UnreportedUpdateAdmissionOutcome &&
      (error.skipped ? opts.run : opts.run || opts.dryRun)
    ) {
      return await reportPreMutationUpdateResult({
        ...error.report,
        ...(error.skipped?.exitCode === 0 ? { status: "skipped" } : {}),
      });
    }
    throw error;
  } finally {
    preparingTarget = false;
  }
}
