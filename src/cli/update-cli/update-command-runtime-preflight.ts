// Target runtime admission, executable identity, and compatible-runtime recovery guidance.
import path from "node:path";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { err as resultError, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { validRange, valid } from "semver";
import { nodeRuntimePathEntries } from "../../../node-runtime-env.mjs";
import { detectCurrentSqliteCapabilities, nodeRuntimeFailure } from "../../../node-sqlite.mjs";
import { formatNodeSecurityWarning, SUPPORTED_NODE_VERSION_RANGE } from "../../../node-version.mjs";
import { isBunRuntime } from "../../daemon/runtime-binary.js";
import {
  buildRuntimeProbeEnv,
  resolveBunRuntimeInfo,
  resolveNodeRuntimeInfo,
} from "../../daemon/runtime-paths.js";
import { isContainerEnvironment } from "../../infra/container-environment.js";
import { resolveExecutableFromPathEnv } from "../../infra/executable-path.js";
import { tryReadJson } from "../../infra/json-files.js";
import { capturePackageActivationRuntime } from "../../infra/package-update-activation-paths.js";
import type { PackageActivationRuntime } from "../../infra/package-update-activation-runtime.types.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { nodeVersionSatisfiesEngine } from "../../infra/runtime-guard.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import {
  createUpdatePreflightDiagnostics,
  type UpdateFailureFact,
} from "../../infra/update-failure-facts.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import {
  createRuntimeUpdateRecoverySteps,
  formatUpdateRecoverySteps,
  type UpdateRecoveryStep,
} from "../../shared/update-outcome.js";
import { resolveNodeVersionManager } from "../../shared/version-manager-path.js";
import { formatCliCommand } from "../command-format.js";
import { quoteCliArg, quotePowerShellArg } from "../quote-cli-arg.js";
import { resolveNodeRunner } from "./shared.js";
import { minimumSupportedNodeVersion } from "./update-command-node-engine.js";
import type { PackageRuntimeRecovery } from "./update-command-node-runtime-resolution.js";
import type { ManagedGatewayRuntimeObservation } from "./update-command-service-context-types.js";
import { resolveServiceRecoveryContext } from "./update-command-service-env.js";
import {
  gatewayServiceCommandUsesRoot,
  tryRealpathOrResolve,
} from "./update-command-service-plan.js";

export type PackageRuntimePreflight = {
  nodeSecurityWarning?: string;
  nodeRunner?: string;
  activationRuntime?: PackageActivationRuntime;
  replacedNodeRunner?: string;
  targetVersion?: string;
};

export async function resolvePackageRuntimePreflight(params: {
  /** Read-only target admission before staging; activation retains capability and identity checks. */
  engineOnly?: boolean;
  channel?: UpdateChannel;
  requestedChannel?: UpdateChannel | null;
  target?: { version: string; nodeEngine: string | null };
  installedRoot?: string;
  timeoutMs?: number;
  nodeRunner?: string;
  root?: string;
  shouldRestart?: boolean;
  alreadyCurrent?: boolean;
  service?: ManagedGatewayRuntimeObservation;
  invocationCwd?: string;
  /** An already-current source checkout retains its launcher across a global-prefix switch. */
  sourceRoot?: string;
  fallbackNodeRunner?: string;
  runtimeRecovery?: PackageRuntimeRecovery;
}): Promise<
  Result<PackageRuntimePreflight, string> & {
    failureFacts?: UpdateFailureFact[];
    recoverySteps?: UpdateRecoveryStep[];
  }
> {
  return await withCommandProcessScope(async () => {
    const verdict = params.service?.serviceUpdateVerdict;
    const nodeRunner = normalizeOptionalString(
      params.alreadyCurrent && !(verdict?.kind === "owned" && verdict.requiresInstallRootRefresh)
        ? (params.service?.serviceNodeRunner ?? params.nodeRunner)
        : (params.nodeRunner ?? params.service?.serviceNodeRunner),
    );
    let nodeSecurityWarning: string | null = null;
    const unchanged = (): PackageRuntimePreflight => ({
      ...(nodeRunner ? { nodeRunner } : {}),
      ...(nodeSecurityWarning ? { nodeSecurityWarning } : {}),
    });
    let target = params.target;
    if (!target && params.installedRoot) {
      const manifest = asNullableRecord(
        await tryReadJson<unknown>(path.join(params.installedRoot, "package.json"), {
          maxBytes: 1024 * 1024,
        }),
      );
      const version = normalizeOptionalString(manifest?.version);
      if (!version) {
        return resultError(
          "Cannot inspect the installed OpenClaw runtime requirement; repair its package.json before retrying openclaw update.",
        );
      }
      target = {
        version,
        nodeEngine: normalizeOptionalString(asNullableRecord(manifest?.engines)?.node) ?? null,
      };
    }
    if (!target) {
      return ok(unchanged());
    }
    const selected = nodeRunner ?? process.execPath;
    let captureError: unknown;
    const captureRuntime = (executable: string) => {
      try {
        return capturePackageActivationRuntime("node", executable);
      } catch (error) {
        captureError = error;
        return undefined;
      }
    };
    let activationRuntime = captureRuntime(selected);
    // The running Bun can have any executable name; a separate service still owns its selection.
    const currentBun =
      process.versions.bun &&
      (!nodeRunner ||
        selected === process.execPath ||
        activationRuntime?.path === (await tryRealpathOrResolve(process.execPath)));
    // Bun has its own capability contract; its emulated Node version is not an engine.
    if (currentBun || isBunRuntime(selected)) {
      if (params.engineOnly) {
        return ok(unchanged());
      }
      const runtimeEnv = buildRuntimeProbeEnv(params.service?.serviceEnv ?? process.env);
      try {
        if (!activationRuntime) {
          throw captureError;
        }
        activationRuntime = { ...activationRuntime, kind: "bun", env: runtimeEnv };
        const runtime = await resolveBunRuntimeInfo(activationRuntime.path, runtimeEnv);
        if (runtime.status === "probe-failed") {
          throw runtime.error;
        }
        if (runtime.status !== "supported") {
          throw new Error(
            runtime.sqliteSelectionError ??
              runtime.capabilityError ??
              "Bun 1.4.4+ with supported node:sqlite is required.",
          );
        }
        // Finalization keeps the updater runtime; service recovery cannot replace it.
        const updater = process.versions.bun
          ? ok<PackageRuntimePreflight, string>({})
          : await resolvePackageRuntimePreflight({ target, timeoutMs: params.timeoutMs });
        return updater.ok
          ? ok({ ...unchanged(), activationRuntime, targetVersion: target.version })
          : updater;
      } catch (error) {
        return resultError(coerceErrorMessage(error));
      }
    }
    const runtime = await resolvePackageRuntimeForPreflight({
      nodeRunner: nodeRunner ? (activationRuntime?.path ?? nodeRunner) : undefined,
      timeoutMs: params.timeoutMs,
    });
    nodeSecurityWarning = formatNodeSecurityWarning(runtime.version);
    const satisfies =
      runtime.failure && !params.engineOnly
        ? false
        : nodeVersionSatisfiesEngine(runtime.version, target.nodeEngine);
    const targetVersion = target.version;
    const runtimeResult = (
      capturedRuntime: PackageActivationRuntime | undefined,
      selectedRunner = nodeRunner,
      replacedNodeRunner?: string,
    ): Result<PackageRuntimePreflight, string> =>
      capturedRuntime
        ? ok({
            ...(selectedRunner ? { nodeRunner: selectedRunner } : {}),
            ...(nodeSecurityWarning ? { nodeSecurityWarning } : {}),
            activationRuntime: capturedRuntime,
            ...(replacedNodeRunner ? { replacedNodeRunner } : {}),
            targetVersion,
          })
        : resultError(coerceErrorMessage(captureError));
    if (satisfies === true) {
      return params.engineOnly ? ok(unchanged()) : runtimeResult(activationRuntime);
    }
    const canRefreshCurrentService =
      params.service?.running && verdict?.kind === "owned" && verdict.refreshDefinition;
    const canRefreshService = verdict?.kind === "owned" && verdict.refreshDefinition;
    const fallbackNodeRunner =
      params.fallbackNodeRunner ??
      (params.shouldRestart &&
      !process.versions.bun &&
      nodeRunner &&
      (params.engineOnly
        ? canRefreshService
        : params.alreadyCurrent
          ? canRefreshCurrentService
          : await gatewayServiceCommandUsesRoot({ root: params.root }))
        ? resolveNodeRunner()
        : undefined);
    if (nodeRunner && fallbackNodeRunner && fallbackNodeRunner !== selected) {
      const fallbackActivationRuntime = captureRuntime(fallbackNodeRunner);
      const fallbackRuntime = await resolvePackageRuntimeForPreflight({
        nodeRunner: fallbackActivationRuntime?.path ?? fallbackNodeRunner,
        timeoutMs: params.timeoutMs,
      });
      const fallbackSatisfies = fallbackRuntime.failure
        ? false
        : nodeVersionSatisfiesEngine(fallbackRuntime.version, target.nodeEngine);
      if (fallbackSatisfies === true) {
        nodeSecurityWarning = formatNodeSecurityWarning(fallbackRuntime.version);
        return runtimeResult(fallbackActivationRuntime, fallbackNodeRunner, nodeRunner);
      }
    }
    if (satisfies !== false) {
      return params.engineOnly ? ok(unchanged()) : runtimeResult(activationRuntime);
    }
    const runtimeRecovery =
      params.runtimeRecovery ??
      (params.engineOnly && params.service?.serviceDefinitionEnv
        ? { env: params.service.serviceDefinitionEnv }
        : undefined);
    const canDiscoverRuntime =
      !params.engineOnly || (params.shouldRestart && (!nodeRunner || canRefreshService));
    if (canDiscoverRuntime && runtimeRecovery && target.nodeEngine) {
      const { resolveTargetNodeRuntime } =
        await import("./update-command-node-runtime-resolution.js");
      const recovered = await resolveTargetNodeRuntime({
        engine: target.nodeEngine,
        // Early admission shares guarded discovery, without provisioning authority.
        recovery: params.engineOnly ? { env: runtimeRecovery.env } : runtimeRecovery,
        timeoutMs: params.timeoutMs,
      });
      if (recovered) {
        // Runtime recovery already admitted this executable; a best-effort warning probe must not block it.
        const recoveredInfo = await resolvePackageRuntimeForPreflight({
          nodeRunner: recovered,
          timeoutMs: params.timeoutMs,
        }).catch(() => null);
        nodeSecurityWarning = formatNodeSecurityWarning(recoveredInfo?.version);
        const recoveredRuntime = captureRuntime(recovered);
        if (!recoveredRuntime) {
          return runtimeResult(recoveredRuntime);
        }
        return runtimeResult(recoveredRuntime, recovered, nodeRunner ?? resolveNodeRunner());
      }
    }
    const runtimePath = runtime.nodeRunner ?? process.execPath;
    const runtimeLabel = `Node ${runtime.version ?? "unknown"} at ${runtimePath}`;
    const engineRange = target.nodeEngine ? validRange(target.nodeEngine) : null;
    const recommendation = minimumSupportedNodeVersion(engineRange ?? "*");
    const requirement = target.nodeEngine ? `Node ${target.nodeEngine}` : "a working Node runtime";
    const context =
      verdict?.kind === "owned" && params.service?.serviceEnv
        ? resolveServiceRecoveryContext({
            serviceEnv: params.service.serviceEnv,
            serviceDefinitionEnv: params.service.serviceDefinitionEnv,
            invocationCwd: params.invocationCwd,
          })
        : undefined;
    const env = context?.env ?? params.service?.serviceEnv ?? process.env;
    const recoveryVersion = valid(targetVersion);
    const recoveryChannel =
      params.requestedChannel ??
      (params.channel === "extended-stable" ? params.channel : undefined);
    const recoveryTarget = [
      "openclaw update",
      recoveryChannel ? `--channel ${recoveryChannel}` : "",
      params.sourceRoot || params.channel === "extended-stable" ? "" : `--tag ${recoveryVersion}`,
    ]
      .filter(Boolean)
      .join(" ");
    const retainedRoot = params.sourceRoot ?? params.root ?? params.installedRoot;
    const retainedEntry = retainedRoot ? path.resolve(retainedRoot, "openclaw.mjs") : undefined;
    const continuation = retainedEntry
      ? formatCliCommand(recoveryTarget, env).replace(
          /^openclaw\b/,
          () =>
            `node ${process.platform === "win32" ? quotePowerShellArg(retainedEntry) : quoteCliArg(retainedEntry)}`,
        )
      : undefined;
    const recoverySteps =
      recommendation && recoveryVersion
        ? createRuntimeUpdateRecoverySteps({
            nodeVersion: recommendation,
            targetVersion: recoveryVersion,
            manager: resolveNodeVersionManager(
              await tryRealpathOrResolve(runtime.nodeRunner ?? resolveNodeRunner()),
              env,
            ),
            container: isContainerEnvironment(),
            contextCommand: context?.command,
            continuation,
          })
        : undefined;
    // An early engine refusal for the service's own Node needs the same owner step when this
    // updater cannot rewrite that service definition; retrying from a new shell Node refuses again.
    const serviceKeepsNode = params.engineOnly
      ? nodeRunner === params.service?.serviceNodeRunner && !canRefreshService
      : params.alreadyCurrent && !canRefreshCurrentService;
    if (
      recoverySteps?.at(-1)?.kind === "continue-update" &&
      serviceKeepsNode &&
      nodeRunner &&
      params.service?.serviceNodeRunner
    ) {
      recoverySteps.splice(-1, 0, {
        kind: "select-runtime",
        instruction: `The Gateway service still selects ${nodeRunner}. Before continuing, have its deployment owner select Node ${recommendation} in the service definition while retaining its installation, service account, and state/config selectors. Switching the shell runtime alone does not update that service definition.`,
      });
    }
    const upgrade = recoverySteps
      ? `Recovery:\n${formatUpdateRecoverySteps(recoverySteps)}`
      : recommendation
        ? "Select a published OpenClaw version before installing it under a supported Node runtime."
        : `No Node version satisfies both this range and this updater's supported range (${SUPPORTED_NODE_VERSION_RANGE}). This candidate version cannot be run by this updater with a supported Node release; install a supported Node and select a compatible OpenClaw target.`;
    const serviceHint =
      params.engineOnly && nodeRunner
        ? `Gateway service Node ${runtime.version ?? "unknown"} at ${runtimePath} requires ${target.nodeEngine}. Install ${recommendation ? `Node ${recommendation}` : "a compatible Node runtime"} and update that service definition, then retry; changing the shell's Node alone does not update the service.`
        : undefined;
    const pathEnv = runtimeRecovery?.env ?? {};
    // Diagnostics name PATH's executable without executing it. Only the shared
    // runtime recovery owner may probe discovered candidates and admit a fallback.
    const pathNodeRunner = params.engineOnly
      ? resolveExecutableFromPathEnv(
          "node",
          nodeRuntimePathEntries(resolveEnvironmentValue(pathEnv, "PATH")).filter((entry) =>
            path.isAbsolute(entry),
          ),
          pathEnv,
          { useCache: false },
        )
      : undefined;
    const runtimeHints = params.engineOnly
      ? [
          `Updater Node ${process.versions.node} at ${process.execPath}.`,
          pathNodeRunner
            ? `PATH Node at ${pathNodeRunner} (version unavailable).`
            : "PATH Node: not found.",
        ]
      : [];
    const diagnostics = createUpdatePreflightDiagnostics({
      check: "node-runtime",
      code: "node-runtime-preflight",
      affectedKey: "engines.node",
      required: `openclaw@${targetVersion} ${requirement}`,
      detected: runtimeLabel,
      installRoot: retainedRoot ? await tryRealpathOrResolve(retainedRoot) : undefined,
      binaryPath: retainedEntry,
      gatewayInstall:
        verdict?.kind === "owned" || verdict?.kind === "unresolved"
          ? await tryRealpathOrResolve(verdict.root)
          : undefined,
      remedy: [runtime.failure, upgrade, serviceHint, ...runtimeHints].filter(Boolean).join("\n"),
    });
    // The refusal block (problem line plus the owner's recovery steps) leads; the blank line
    // separates it from the diagnostics that stay in the saved report.
    const owner =
      nodeRunner && nodeRunner === params.service?.serviceNodeRunner
        ? "the Gateway service runs"
        : "this updater runs";
    const problem = `Update refused: openclaw@${targetVersion} needs ${requirement}, but ${owner} ${runtimeLabel}. No changes were made.`;
    const refusal = recommendation
      ? [problem, ...(recoverySteps ? [formatUpdateRecoverySteps(recoverySteps)] : [upgrade])]
      : [
          `Update refused: no supported Node release satisfies openclaw@${targetVersion}'s ${requirement}. Select a compatible OpenClaw version. No changes were made.`,
        ];
    const summary = refusal.join("\n");
    return {
      ...(recoverySteps ? { recoverySteps } : {}),
      ...resultError<PackageRuntimePreflight, string>(`${summary}\n\n${diagnostics.message}`),
      // Preserve the single Node refusal fact; the error retains the full diagnostic.
      failureFacts: diagnostics.failureFacts.slice(0, 1),
    };
  });
}

async function resolvePackageRuntimeForPreflight(params: {
  nodeRunner?: string;
  timeoutMs?: number;
}): Promise<{ version: string | null; nodeRunner?: string; failure: string | null }> {
  const nodeRunner = normalizeOptionalString(params.nodeRunner);
  if (!nodeRunner) {
    const version = process.versions.node ?? null;
    return {
      version,
      failure: nodeRuntimeFailure(version, await detectCurrentSqliteCapabilities()),
    };
  }
  const runtime = await resolveNodeRuntimeInfo(
    nodeRunner,
    process.env,
    params.timeoutMs ?? UPDATE_RUNNER_TIMEOUT_MS,
  );
  return {
    version: runtime.status === "probe-failed" ? null : runtime.version,
    failure:
      runtime.status === "probe-failed" ? runtime.error.message : (runtime.capabilityError ?? null),
    nodeRunner,
  };
}
