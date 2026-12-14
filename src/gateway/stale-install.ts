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
  beginGatewayInstallationTrial,
  getGatewaySuspendAdmissionPhase,
  onGatewaySuspendAdmissionChange,
} from "../process/gateway-work-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { LegacyTrial } from "../update/legacy-trial-record.js";
import type { Trial } from "../update/store.js";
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
  readiness?: PreparedReadinessChecker;
  pendingTrial?: { trial: Trial; admission: ReturnType<typeof beginGatewayInstallationTrial> };
  legacyTrial?: LegacyTrial;
  legacyTrialChecked?: boolean;
  legacyTrialCheck?: Promise<void>;
  recoverTrialHistory?: () => Promise<boolean>;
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
    onReplacement,
  };
  installationState.observer?.pendingTrial?.admission.dispose();
  installationState.observer = observer;
  let releaseLease = () => {};
  try {
    releaseLease = gatewayInstallRoot
      ? acquirePackageReleaseLease(gatewayInstallRoot)
      : releaseLease;
  } catch {}
  const releaseSuspension = onGatewaySuspendAdmissionChange((phase) => {
    if (phase !== "accepting") {
      observer.replacement = undefined;
    }
  });
  return () => {
    observer.pendingTrial?.admission.dispose();
    releaseSuspension();
    try {
      releaseLease();
    } catch {}
    if (installationState.observer === observer) {
      installationState.observer = undefined;
    }
  };
}

export function getGatewayInstallationReplacement(): GatewayInstallationReplacement | undefined {
  return installationState.observer?.replacement;
}

function recordReplacement(observer: InstallationObserver, onDisk?: InstallationIdentity): void {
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
    if (process.env.OPENCLAW_LAUNCHER_IPC === "1" && !observer.pendingTrial) {
      const { readTrial } = await import("../update/store.js");
      const trial = await readTrial();
      if (installationState.observer === observer && trial?.v === 2 && trial.phase === "trial") {
        observer.pendingTrial = { trial, admission: beginGatewayInstallationTrial() };
      }
    }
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
      const settled = await announceReady(observer.running.buildId).finally(
        schedulePluginMaintenance,
      );
      if (observer.pendingTrial) {
        const { trial, admission } = observer.pendingTrial;
        if (
          settled?.phase !== "committed" ||
          settled.outcome?.status !== "succeeded" ||
          settled.runId !== trial.runId ||
          settled.target !== trial.target ||
          settled.version !== trial.version ||
          settled.buildId !== trial.buildId ||
          settled.version !== observer.running.version ||
          (settled.buildId && settled.buildId !== observer.running.buildId) ||
          (settled.outcome.buildId && settled.outcome.buildId !== observer.running.buildId)
        ) {
          return;
        }
        admission.commit();
        observer.pendingTrial = undefined;
      }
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
      if (!version || version.length > 96 || !buildId || buildId.length > 96) {
        return false;
      }
      const replaced = version !== observer.running.version || buildId !== observer.running.buildId;
      if (
        replaced &&
        !(observer.updateKey && (await isInstallationHeldByUpdateRun(observer.updateKey)))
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
