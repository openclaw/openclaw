import { isDeepStrictEqual } from "node:util";
import { formatErrorMessage as formatRawErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type {
  RuntimeConfigWriteApplicationClaim,
  RuntimeConfigWriteApplicationStatus,
} from "../config/runtime-write-application.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorStackWithMessage, readErrorCause } from "../infra/errors.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  runOutsideGatewayRootWorkAdmission,
  runWithGatewayReloadWaitingRoot,
} from "../process/gateway-work-admission.js";
import { getVerifiedSshWrite, rememberVerifiedSshWrite } from "../secrets/runtime-state.js";
import type {
  GatewayConfigReloadCandidate,
  GatewayConfigReloaderOptions,
  VerifiedSshDestinations,
} from "./config-reload.types.js";
import { PluginAdmittedWorkDeferredError } from "./server-plugin-reload-cleanup.js";
import { GatewayConfigReloadSupersededError } from "./server-reload-contracts.js";

export function isConfigReloadSuperseded(error: unknown): boolean {
  const cause =
    error instanceof PluginRuntimeApplicationError && !error.details.committed
      ? error.cause
      : error;
  return cause instanceof GatewayConfigReloadSupersededError;
}

export function isDeferredPluginApplication(
  error: unknown,
): error is PluginRuntimeApplicationError & { cause: PluginAdmittedWorkDeferredError } {
  return (
    error instanceof PluginRuntimeApplicationError &&
    !error.details.committed &&
    error.cause instanceof PluginAdmittedWorkDeferredError
  );
}

function readStackFrames(error: unknown): string {
  const stack = error instanceof Error ? error.stack : undefined;
  const firstFrame = typeof stack === "string" ? stack.search(/\n\s+at /u) : -1;
  return firstFrame < 0 || !stack ? "" : stack.slice(firstFrame);
}

export function formatConfigReloadFailure(error: unknown): string {
  const cause = readErrorCause(error);
  const causeText =
    cause === undefined
      ? ""
      : `\nCaused by: ${cause instanceof Error ? formatErrorStackWithMessage(cause) : formatRawErrorMessage(cause)}`;
  return `config reload failed: ${String(error)}${readStackFrames(error)}${causeText}`;
}

export async function promoteAcceptedConfigSnapshot(
  snapshot: ConfigFileSnapshot,
  reason: string,
  opts: Pick<GatewayConfigReloaderOptions, "promoteSnapshot" | "log">,
) {
  if (!opts.promoteSnapshot || !snapshot.exists || !snapshot.valid) {
    return;
  }
  try {
    await opts.promoteSnapshot(snapshot, reason);
  } catch (err) {
    opts.log.warn(`config reload last-known-good promotion failed: ${String(err)}`);
  }
}

export class GatewayConfigImmediateUpdateError extends Error {
  constructor(readonly requirement: "plugin-update-required" | "gateway-update-required") {
    super(
      "The plugin or restart requirement changed before activation. Complete that update separately, then retry the saved sign-in.",
    );
  }
}

export function reportConfigReloadFailure(params: {
  error: unknown;
  candidate: GatewayConfigReloadCandidate | null;
  retry: AbortController | undefined;
  signal: AbortSignal;
  onIdle: () => void;
  log: GatewayConfigReloaderOptions["log"];
}): AbortController | undefined {
  const { error, candidate, retry, signal, onIdle, log } = params;
  const deferred = isDeferredPluginApplication(error) ? error.cause : undefined;
  if (!deferred) {
    settleCandidateApplications(
      candidate,
      error instanceof GatewayConfigImmediateUpdateError &&
        candidate?.application?.verifiedSshDestinations
        ? error.requirement
        : "failed",
    );
    log.error(formatConfigReloadFailure(error));
    return retry;
  }
  settleCandidateApplications(candidate, {
    status: "deferred",
    reason: deferred.message,
    appliesWhen:
      "After the retained plugin work finishes, or after a Gateway restart. The previous plugin configuration remains active until then.",
  });
  if (retry) {
    return retry;
  }
  const observation = new AbortController();
  const retrySignal = AbortSignal.any([signal, observation.signal]);
  void Promise.all([
    ...deferred.instances.map((instance) => instance.waitForIdle(retrySignal)),
    ...deferred.retirements.map((retirement) =>
      racePromiseWithAbortSignal(retirement, retrySignal),
    ),
  ]).then(
    () => {
      if (!retrySignal.aborted) {
        onIdle();
      }
    },
    () => {},
  );
  log.info(
    `config reload deferred: ${String(error)}; retrying automatically after admitted work and cleanup settle`,
  );
  return observation;
}

export function candidateApplications(candidate: GatewayConfigReloadCandidate | null | undefined) {
  return [candidate?.application, ...(candidate?.carriedApplications ?? [])].filter(
    (application): application is RuntimeConfigWriteApplicationClaim => application !== undefined,
  );
}

export function candidateVerifiedSshDestinations(
  candidate: GatewayConfigReloadCandidate | null,
): VerifiedSshDestinations {
  const direct =
    candidate?.origin === "write" ? candidate.runtimeRefresh?.verifiedSshDestinations : undefined;
  return new Map(
    [direct, ...(candidate?.carriedSshWrites ?? [])]
      .toReversed()
      .flatMap((write) => (write ? Array.from(write) : [])),
  );
}

export function runWithCandidateWaitingRoots<T>(
  run: () => Promise<T>,
  candidate?: GatewayConfigReloadCandidate | null,
): Promise<T> {
  const invoke =
    captureGatewayRootWorkAdmissionContinuationScope()?.run ?? runOutsideGatewayRootWorkAdmission;
  let transaction = () => invoke(run);
  for (const application of candidateApplications(candidate)) {
    const continuation = application.runTransaction;
    if (continuation) {
      const next = transaction;
      transaction = () => continuation(() => runWithGatewayReloadWaitingRoot(next));
    }
  }
  return transaction();
}

export function settleCandidateApplications(
  candidate: GatewayConfigReloadCandidate | null | undefined,
  status: RuntimeConfigWriteApplicationStatus,
) {
  for (const application of candidateApplications(candidate)) {
    application.settle(
      status === "applied" &&
        candidate &&
        application.isCarriedBy?.(candidate.compareConfig) === false
        ? "superseded"
        : status,
    );
  }
}

export function transferCandidateApplications(
  candidate: GatewayConfigReloadCandidate | null,
  nextConfig: OpenClawConfig | undefined,
  carriedSshWrites: VerifiedSshDestinations[],
): RuntimeConfigWriteApplicationClaim[] {
  const carried: RuntimeConfigWriteApplicationClaim[] = [];
  for (const application of candidateApplications(candidate)) {
    if (nextConfig && application.isCarriedBy?.(nextConfig)) {
      carried.push(application);
    } else {
      application.settle("superseded");
    }
  }
  if (candidate && nextConfig) {
    const previous = candidate.compareConfig.gateway?.nodes?.ssh;
    const next = nextConfig.gateway?.nodes?.ssh;
    for (const write of [
      candidate.runtimeRefresh?.verifiedSshDestinations,
      ...(candidate.carriedSshWrites ?? []),
    ]) {
      if (!write || !next) {
        continue;
      }
      if (carried.some((claim) => claim.verifiedSshDestinations === write)) {
        carriedSshWrites.push(write);
        continue;
      }
      const retained = new Map(
        [...write].filter(
          ([name]) => next[name] && isDeepStrictEqual(previous?.[name], next[name]),
        ),
      );
      if (!retained.size) {
        continue;
      }
      if (retained.size === write.size) {
        carriedSshWrites.push(write);
        continue;
      }
      const verified = getVerifiedSshWrite(write);
      if (verified) {
        rememberVerifiedSshWrite(retained, verified.snapshot, verified.expectedRevision);
      }
      carriedSshWrites.push(retained);
    }
  }
  if (candidate) {
    delete candidate.application;
    delete candidate.carriedApplications;
  }
  return carried;
}

export function createObservedCandidate(
  snapshot: ConfigFileSnapshot,
  epoch: number,
  previous: (GatewayConfigReloadCandidate | null)[],
): GatewayConfigReloadCandidate | null {
  const carriedSshWrites: VerifiedSshDestinations[] = [];
  const carriedApplications = [...new Set(previous)].flatMap((candidate) =>
    transferCandidateApplications(
      candidate,
      snapshot.valid ? snapshot.sourceConfig : undefined,
      carriedSshWrites,
    ),
  );
  return carriedApplications.length > 0 || carriedSshWrites.length > 0
    ? {
        config: snapshot.config,
        compareConfig: snapshot.sourceConfig,
        persistedHash: snapshot.hash,
        snapshot,
        epoch,
        origin: "file",
        carriedApplications,
        carriedSshWrites,
      }
    : null;
}
