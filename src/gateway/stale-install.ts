import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileHandleBounded } from "@openclaw/fs-safe/advanced";
import {
  coerceErrorMessage,
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { formatCliCommand } from "../cli/command-format.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  resolveOpenClawInstallationRootSync,
  resolveOpenClawPackageRootSync,
} from "../infra/openclaw-root.js";
import { isPackageLifecyclePending } from "../infra/package-lifecycle-pending.js";
import { hasNodeErrorCode, isPathInside } from "../infra/path-guards.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import { listActiveDiagnosticPhases } from "../logging/diagnostic-phase.js";
import { writeConsoleDiagnosticWarning } from "../logging/json-console-line.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getGatewaySuspendAdmissionPhase,
  onGatewaySuspendAdmissionChange,
} from "../process/gateway-work-admission.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { LegacyTrial } from "../update/legacy-trial-record.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import type { PreparedReadinessChecker } from "./health/types.js";
import { isGatewayTransportError } from "./transport-error.js";

export const GATEWAY_STALE_INSTALL_CLOSE_REASON =
  "gateway install changed; run: openclaw gateway restart";

export type GatewayStaleConnectionReason = "installation-replaced" | "legacy-handler-unavailable";

export function classifyGatewayStaleConnectionError(
  error: unknown,
): GatewayStaleConnectionReason | undefined {
  if (coerceErrorMessage(error).includes(GATEWAY_STALE_INSTALL_CLOSE_REASON)) {
    return "installation-replaced";
  }
  if (
    isGatewayTransportError(error) &&
    error.kind === "closed" &&
    error.code === 1011 &&
    error.reason === "gateway message handler unavailable"
  ) {
    return "legacy-handler-unavailable";
  }
  return undefined;
}

const gatewayInstallRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });

type InstallationIdentity = { version: string; buildId: string | null };

export type GatewayInstallationReplacement = {
  running: InstallationIdentity;
  onDisk?: InstallationIdentity;
  detectedAt: number;
  message: string;
  reason: string;
};

type InstallationObserver = {
  root: string | null;
  installationRoot: string | null;
  updateKey: string | null;
  running: InstallationIdentity;
  onReplacement: (fact: GatewayInstallationReplacement) => void;
  replacement?: GatewayInstallationReplacement;
  check?: Promise<boolean>;
  settle?: Promise<void>;
  readiness?: PreparedReadinessChecker;
  legacyTrial?: LegacyTrial;
  legacyTrialChecked?: boolean;
  legacyTrialCheck?: Promise<void>;
  legacyTrialSettlement: Deferred<boolean>;
  recoverTrialHistory?: () => Promise<boolean>;
  pluginMaintenanceRunning?: boolean;
};

const installationState = resolveGlobalSingleton<{
  observer?: InstallationObserver;
  stopListener?: boolean;
}>(Symbol.for("openclaw.gatewayInstallationReplacement"), () => ({}));

export function registerGatewayInstallationReplacementHandler(
  onReplacement: InstallationObserver["onReplacement"],
): () => void {
  const installationRoot = gatewayInstallRoot
    ? resolveOpenClawInstallationRootSync(gatewayInstallRoot, process.argv[1])
    : null;
  const observer: InstallationObserver = {
    root: gatewayInstallRoot,
    installationRoot,
    updateKey: installationRoot ? resolveUpdateInstallRoot(installationRoot) : null,
    running: { version: VERSION, buildId: resolveRuntimeServiceBuildId() },
    legacyTrialSettlement: createDeferredCore<boolean>(),
    onReplacement,
  };
  installationState.observer = observer;
  const releaseSuspension = onGatewaySuspendAdmissionChange((phase) => {
    if (phase !== "accepting") {
      observer.replacement = undefined;
    }
  });
  return () => {
    releaseSuspension();
    observer.legacyTrialSettlement.resolve(false);
    if (installationState.observer === observer) {
      installationState.observer = undefined;
    }
  };
}

export function waitForLegacyTrialSettlement(buildId: string, signal: AbortSignal) {
  const observer = installationState.observer;
  if (!observer || observer.running.buildId !== buildId) {
    throw new Error(
      "Release trial is not settled. Start the Gateway to finish activation or rollback, then retry the database operation.",
    );
  }
  return racePromiseWithAbortSignal(observer.legacyTrialSettlement.promise, signal);
}

export function getGatewayInstallationReplacement(): GatewayInstallationReplacement | undefined {
  return installationState.observer?.replacement;
}

function identityText({ version, buildId }: InstallationIdentity): string {
  return `${version} build ${buildId ?? "unknown"}`;
}

function recordReplacement(observer: InstallationObserver, onDisk?: InstallationIdentity): void {
  if (
    installationState.observer !== observer ||
    observer.replacement ||
    getGatewaySuspendAdmissionPhase() !== "accepting"
  ) {
    return;
  }
  const message = `Installation replaced: running ${identityText(observer.running)}; on-disk ${onDisk ? identityText(onDisk) : "runtime chunks unavailable"}.`;
  const fact: GatewayInstallationReplacement = {
    running: observer.running,
    ...(onDisk ? { onDisk } : {}),
    detectedAt: Date.now(),
    message,
    reason: `gateway.installation_replaced: ${message}`,
  };
  observer.replacement = fact;
  observer.onReplacement(fact);
}

async function readInstallationMetadata(file: string): Promise<unknown> {
  try {
    if (!(await fs.lstat(file)).isFile()) {
      return null;
    }
    const handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!(await handle.stat()).isFile()) {
        return null;
      }
      const raw = await readFileHandleBounded({ read: handle.read.bind(handle) }, 16 * 1024);
      return JSON.parse(raw.toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function captureGatewayInstallationTrial(
  readiness: PreparedReadinessChecker,
): Promise<void> {
  if (process.env.OPENCLAW_LAUNCHER_IPC === "1" && !installationState.stopListener) {
    installationState.stopListener = true;
    process.on("message", (message: unknown) => {
      if (asNullableRecord(message)?.type !== "openclaw.stop") {
        return;
      }
      try {
        const current = installationState.observer?.readiness?.();
        const phases = listActiveDiagnosticPhases().slice(-6);
        if (current && !current.ready && phases.length > 0) {
          writeConsoleDiagnosticWarning(
            `[gateway] startup phase: ${phases.at(-1)} starting total=${performance.now().toFixed(1)}ms; stopped before ready; failing: ${current.failing.join(", ")}; open phases: ${phases.join(" > ")}`,
          );
        }
      } finally {
        process.kill(process.pid, "SIGTERM");
      }
    });
    process.channel?.unref();
  }
  const observer = installationState.observer;
  if (!observer) {
    return;
  }
  observer.readiness = readiness;
  try {
    const { captureLegacyTrial } = await import("../update/legacy-trial.js");
    observer.legacyTrial = await captureLegacyTrial(observer.root, observer.running.buildId);
  } catch (error) {
    createSubsystemLogger("gateway/update-run").warn(
      `Could not capture the update trial before readiness: ${coerceErrorMessage(error)}`,
    );
  }
}

export async function announceGatewayInstallationReady(
  readiness: PreparedReadinessChecker,
): Promise<void> {
  const observer = installationState.observer;
  if (!observer) {
    return;
  }
  observer.readiness = readiness;
  try {
    await disarmInstallationLegacyTrial(observer);
  } catch (error) {
    createSubsystemLogger("gateway/update-run").warn(
      `Could not settle the update trial; maintenance will retry: ${coerceErrorMessage(error)}`,
    );
  }
  const recover = observer.recoverTrialHistory;
  if (recover) {
    observer.recoverTrialHistory = undefined;
    void recover().then(
      (completed) => {
        if (!completed) {
          observer.recoverTrialHistory = recover;
        }
      },
      (error: unknown) => {
        observer.recoverTrialHistory = recover;
        createSubsystemLogger("gateway/update-run").warn(
          `Update readiness history was not recorded; maintenance will retry: ${coerceErrorMessage(error)}`,
        );
      },
    );
  }
}

function disarmInstallationLegacyTrial(observer: InstallationObserver): Promise<void> {
  const readiness = observer.readiness;
  if (observer.legacyTrialChecked || !readiness) {
    return Promise.resolve();
  }
  observer.legacyTrialCheck ??= readiness
    .prepare()
    .then(async (prepared) => {
      if (!prepared.publish().coreReady) {
        return;
      }
      const { announceReady, observeLegacyTrialReadiness, schedulePluginMaintenance } =
        await import("../update/gateway-trial.js");
      await announceReady(observer.running.buildId).finally(() =>
        schedulePluginMaintenance(observer),
      );
      observer.recoverTrialHistory = await observeLegacyTrialReadiness(
        observer.running.buildId,
        observer.root,
        observer.legacyTrial,
      );
      observer.legacyTrialChecked = true;
      observer.legacyTrialSettlement.resolve(Boolean(observer.recoverTrialHistory));
    })
    .finally(() => {
      observer.legacyTrialCheck = undefined;
    });
  return observer.legacyTrialCheck;
}

async function readInstalledIdentity(root: string): Promise<InstallationIdentity | undefined> {
  const metadata = asNullableRecord(
    await readInstallationMetadata(path.join(root, "dist", "build-info.json")),
  );
  const version = normalizeNullableString(metadata?.version);
  const buildId = normalizeNullableString(metadata?.buildId);
  if (!version || version.length > 96 || !buildId || buildId.length > 96) {
    return undefined;
  }
  return { version, buildId };
}

// npm removes the old package before it writes the new one, so a missing chunk records the
// replacement only once the new manifest exists and the lifecycle marker is gone.
function settleMissingChunkReplacement(observer: InstallationObserver): void {
  const root = observer.installationRoot ?? observer.root;
  if (!root || observer.replacement || observer.settle) {
    return;
  }
  observer.settle = (async () => {
    await fs.access(path.join(root, "package.json"));
    if (!(await isPackageLifecyclePending(root))) {
      recordReplacement(observer, await readInstalledIdentity(root));
    }
  })()
    .catch(() => {})
    .finally(() => {
      observer.settle = undefined;
    });
}

export async function checkGatewayInstallationReplacement(): Promise<boolean> {
  const observer = installationState.observer;
  if (observer?.readiness) {
    await announceGatewayInstallationReady(observer.readiness);
  }
  const root = observer?.installationRoot;
  if (
    !observer ||
    !root ||
    !observer.running.buildId ||
    observer.replacement ||
    getGatewaySuspendAdmissionPhase() !== "accepting"
  ) {
    return Boolean(observer?.replacement);
  }
  if (observer.check) {
    return observer.check;
  }
  observer.check = readInstalledIdentity(root)
    .then(async (onDisk) => {
      if (!onDisk) {
        return false;
      }
      const replaced =
        onDisk.version !== observer.running.version || onDisk.buildId !== observer.running.buildId;
      if (
        replaced &&
        !(await isPackageLifecyclePending(root)) &&
        !(observer.updateKey && (await isInstallationHeldByUpdateRun(observer.updateKey)))
      ) {
        recordReplacement(observer, onDisk);
      }
      return replaced;
    })
    .finally(() => {
      observer.check = undefined;
    });
  return observer.check;
}

async function isInstallationHeldByUpdateRun(installRoot: string): Promise<boolean> {
  try {
    const [{ prepareManagedHandoffParentStore }, { resolveServiceManagerEnv }] = await Promise.all([
      import("../infra/update-managed-service-handoff-worker.js"),
      import("../daemon/service-process-env.js"),
    ]);
    const store = await prepareManagedHandoffParentStore({
      installRoot,
      serviceManagerEnv: resolveServiceManagerEnv(),
    });
    try {
      const held = await store.read(installRoot);
      if (held.kind !== "current") {
        return false;
      }
      for (const holder of [held.lease.executor, held.lease.helper]) {
        if (await store.isProcessIdentityCurrent(holder)) {
          return true;
        }
      }
      return false;
    } finally {
      await store.close();
    }
  } catch {
    return false;
  }
}

export function classifyGatewayStaleInstall(error: unknown): {
  error: ErrorShape;
  restartCommand: string;
} | null {
  const observer = installationState.observer;
  const root = observer?.root ?? gatewayInstallRoot;
  const candidates = collectErrorGraphCandidates(error, readErrorCauses);
  const missingRuntime = candidates.some((candidate) => isMissingRuntimeChunk(candidate, root));
  // A replaced installation breaks resolvable imports too: a chunk this process already
  // loaded can link against a package whose exports moved. That failure names only the
  // specifier, so it is attributable solely once the build-id check has recorded the
  // replacement; without that fact it is indistinguishable from a source bug.
  const replacedLink =
    Boolean(observer?.replacement) &&
    candidates.some((candidate) => isExportLinkFailure(candidate));
  if (!missingRuntime && !replacedLink) {
    return null;
  }
  if (observer) {
    settleMissingChunkReplacement(observer);
  }
  const replacement = observer?.replacement;
  // Report the known running build immediately, without declaring a replacement
  // before the asynchronous manifest and lifecycle checks settle.
  const diagnostic =
    replacement?.message ??
    (observer
      ? `Running ${identityText(observer.running)}; on-disk runtime chunks unavailable.`
      : undefined);
  const restartCommand = formatCliCommand("openclaw gateway restart");
  return {
    error: errorShape(
      ErrorCodes.UNAVAILABLE,
      `The running Gateway can no longer load part of its OpenClaw installation. The installation may have changed while the Gateway was running.${diagnostic ? ` ${diagnostic}` : ""} Restart it with: ${restartCommand}`,
      {
        details: {
          code: "STALE_INSTALL",
          restartCommand,
          ...(observer
            ? {
                runningBuildId: observer.running.buildId,
                onDiskBuildId: replacement?.onDisk?.buildId ?? null,
              }
            : {}),
        },
        retryable: false,
      },
    ),
    restartCommand,
  };
}

/** Node reports an ESM export mismatch as a bare SyntaxError: no code, no url, no path. */
function isExportLinkFailure(error: unknown): boolean {
  return error instanceof SyntaxError && error.message.includes("does not provide an export named");
}

function isMissingRuntimeChunk(error: unknown, root: string | null): boolean {
  if (
    !root ||
    !(error instanceof Error) ||
    !(hasNodeErrorCode(error, "ERR_MODULE_NOT_FOUND") || hasNodeErrorCode(error, "ENOENT"))
  ) {
    return false;
  }
  const { url, path: errorPath } = error as Error & { url?: unknown; path?: unknown };
  let missingPath: string;
  try {
    missingPath =
      typeof url === "string" ? fileURLToPath(url) : typeof errorPath === "string" ? errorPath : "";
  } catch {
    return false;
  }
  return (
    path.isAbsolute(missingPath) &&
    isPathInside(root, missingPath) &&
    /^(?:dist|src)[/\\].*\.[cm]?js$/u.test(path.relative(root, missingPath))
  );
}
