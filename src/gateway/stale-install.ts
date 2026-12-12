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
import {
  resolveOpenClawInstallationRootSync,
  resolveOpenClawPackageRootSync,
} from "../infra/openclaw-root.js";
import { acquirePackageReleaseLease } from "../infra/package-release-lease.js";
import { hasNodeErrorCode, isPathInside } from "../infra/path-guards.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import { listActiveDiagnosticPhases } from "../logging/diagnostic-phase.js";
import { writeConsoleDiagnosticWarning } from "../logging/json-console-line.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getGatewaySuspendAdmissionPhase,
  onGatewaySuspendAdmissionChange,
} from "../process/gateway-work-admission.js";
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
  // Published June Gateways report failed runtime imports before STALE_INSTALL existed.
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

// The install root is process-stable; capture it before an upgrade can replace
// package metadata, then consult it only after a dynamic import has failed.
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
  /** The update lease key of the installation, captured with it. */
  updateKey: string | null;
  running: InstallationIdentity;
  onReplacement: (fact: GatewayInstallationReplacement) => void;
  replacement?: GatewayInstallationReplacement;
  check?: Promise<boolean>;
  readiness?: PreparedReadinessChecker;
  legacyTrial?: LegacyTrial;
  legacyTrialChecked?: boolean;
  legacyTrialCheck?: Promise<void>;
  recoverTrialHistory?: () => Promise<boolean>;
};

// SDK chunks and the Gateway share one process owner without loading restart machinery.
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
    onReplacement,
  };
  installationState.observer = observer;
  // A Gateway keeps loading files from its release after the link moves on.
  let releaseLease = () => {};
  try {
    releaseLease = gatewayInstallRoot
      ? acquirePackageReleaseLease(gatewayInstallRoot)
      : releaseLease;
  } catch {
    // Without a lease the release still survives collection for 24 hours.
  }
  const releaseSuspension = onGatewaySuspendAdmissionChange((phase) => {
    if (phase !== "accepting") {
      // A host operation may restore the running installation before reopening.
      observer.replacement = undefined;
    }
  });
  return () => {
    releaseSuspension();
    try {
      releaseLease();
    } catch {
      // A lease left behind by a stopped Gateway is ignored as soon as its process is gone.
    }
    if (installationState.observer === observer) {
      installationState.observer = undefined;
    }
  };
}

export function getGatewayInstallationReplacement(): GatewayInstallationReplacement | undefined {
  return installationState.observer?.replacement;
}

function recordReplacement(observer: InstallationObserver, onDisk?: InstallationIdentity): void {
  // A live suspension owns installation changes and their stop/restart handoff.
  if (
    installationState.observer !== observer ||
    observer.replacement ||
    getGatewaySuspendAdmissionPhase() !== "accepting"
  ) {
    return;
  }
  const identity = ({ version, buildId }: InstallationIdentity) =>
    `${version} build ${buildId ?? "unknown"}`;
  const message = `Installation replaced: running ${identity(observer.running)}; on-disk ${onDisk ? identity(onDisk) : "runtime chunks unavailable"}.`;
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
      // This is one bounded observation, not write authority. A later tick observes replacement.
      // Expose only read: fs-safe's optional fd size hint performs synchronous fstat calls.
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
  // IPC also reaches Windows, where POSIX signals cannot request a graceful child stop.
  // Listening before readiness lets a trial that never became ready stop and say where it was.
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
          // The launcher keeps the last phase line in the rollback reason and this whole line
          // in the stderr tail it records on the update run.
          writeConsoleDiagnosticWarning(
            `[gateway] startup phase: ${phases.at(-1)} starting total=${performance.now().toFixed(1)}ms; stopped before ready; failing: ${current.failing.join(", ")}; open phases: ${phases.join(" > ")}`,
          );
        }
      } finally {
        process.kill(process.pid, "SIGTERM");
      }
    });
    // The listener must receive stop requests without keeping a settled Gateway alive.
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
      await announceReady(observer.running.buildId).finally(schedulePluginMaintenance);
      observer.recoverTrialHistory = await observeLegacyTrialReadiness(
        observer.running.buildId,
        observer.root,
        observer.legacyTrial,
      );
      observer.legacyTrialChecked = true;
    })
    .finally(() => {
      observer.legacyTrialCheck = undefined;
    });
  return observer.legacyTrialCheck;
}

async function hasInstalledDependencyPackage(root: string, depName: string): Promise<boolean> {
  if (!depName || depName.includes("..") || path.isAbsolute(depName)) {
    return true;
  }
  const segments = depName.split("/");
  let dir = root;
  while (true) {
    try {
      await fs.access(path.join(dir, "node_modules", ...segments, "package.json"));
      return true;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) {
        return false;
      }
      dir = parent;
    }
  }
}

async function areInstallationDependenciesPresent(root: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(root, "package.json"), "utf8");
  } catch (error) {
    // Minimal synthetic roots without package.json do not declare runtime dependencies.
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  const pkg = asNullableRecord(parsed);
  const dependencies = asNullableRecord(pkg?.dependencies);
  if (!dependencies) {
    return true;
  }
  const depNames = Object.keys(dependencies);
  for (const depName of depNames) {
    if (!(await hasInstalledDependencyPackage(root, depName))) {
      return false;
    }
  }
  return true;
}

/** Maintenance checks the installed build; requests only consume recorded facts. */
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
  observer.check = readInstallationMetadata(path.join(root, "dist", "build-info.json"))
    .then(async (value) => {
      const metadata = asNullableRecord(value);
      const version = normalizeNullableString(metadata?.version);
      const buildId = normalizeNullableString(metadata?.buildId);
      // npm can temporarily remove or partially replace metadata. Wait for a complete identity.
      if (!version || version.length > 96 || !buildId || buildId.length > 96) {
        return false;
      }
      const replaced = version !== observer.running.version || buildId !== observer.running.buildId;
      if (
        replaced &&
        !(observer.updateKey && (await isInstallationHeldByUpdateRun(observer.updateKey))) &&
        (await areInstallationDependenciesPresent(root))
      ) {
        recordReplacement(observer, { version, buildId });
      }
      return replaced;
    })
    .finally(() => {
      observer.check = undefined;
    });
  return observer.check;
}

/**
 * The update run owns the installation while it holds the install lease: it stops
 * and restarts this Gateway itself. A self-restart into the new package during the
 * run races its Doctor and Gateway start. A Gateway the run leaves stale restarts on
 * a later check, after the run releases the lease.
 */
async function isInstallationHeldByUpdateRun(installRoot: string): Promise<boolean> {
  try {
    // Lease reads and process probes are synchronous; they run in the handoff worker.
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
    // An unreadable lease cannot hold the installation; keep today's self-restart.
    return false;
  }
}

export function classifyGatewayStaleInstall(error: unknown): {
  error: ErrorShape;
  restartCommand: string;
} | null {
  const observer = installationState.observer;
  const root = observer?.root ?? gatewayInstallRoot;
  const missingRuntime = collectErrorGraphCandidates(error, readErrorCauses).some((candidate) =>
    isMissingRuntimeChunk(candidate, root),
  );
  if (!missingRuntime) {
    return null;
  }
  if (observer) {
    recordReplacement(observer);
  }
  const restartCommand = formatCliCommand("openclaw gateway restart");
  return {
    error: errorShape(
      ErrorCodes.UNAVAILABLE,
      `The running Gateway can no longer load part of its OpenClaw installation. The installation may have changed while the Gateway was running. Restart it with: ${restartCommand}`,
      { details: { code: "STALE_INSTALL", restartCommand }, retryable: false },
    ),
    restartCommand,
  };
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
