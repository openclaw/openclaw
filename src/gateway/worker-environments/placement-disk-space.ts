import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionPlacementDiskSpace } from "../../../packages/gateway-protocol/src/schema/session-placement.js";
import { computeBackoff } from "../../infra/backoff.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { StaleWorkerBuildError } from "./admission.js";
import { getNodeBundleTunnelDeviceId } from "./node-carrier-binding.js";
import type {
  WorkerPlacementDiskSpaceReader,
  WorkerPlacementRunnerAvailabilityReader,
} from "./placement-projector.js";
import type {
  WorkerSessionPlacementRecord,
  WorkerSessionPlacementStore,
} from "./placement-store.js";
import { isExactAttachedEnvironment } from "./placement-target.js";
import type { WorkerEnvironmentService } from "./service.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const DISK_SPACE_PROBE_CONCURRENCY = 8;
const DISK_SPACE_PROBE_TIMEOUT_MS = 30_000;
const IDLE_DISK_SPACE_REFRESH_MS = 15 * 60_000;
const PROBE_RETRY = { initialMs: 60_000, maxMs: IDLE_DISK_SPACE_REFRESH_MS, factor: 2, jitter: 0 };

const REMOTE_DISK_SPACE_PROBE_JS = String.raw`
const fs = require("node:fs");
fs.statfs(process.argv[1], { bigint: true }, (error, stats) => {
  if (error) throw error;
  process.stdout.write(JSON.stringify({
    availableBytes: String(stats.bavail * stats.bsize),
    totalBytes: String(stats.blocks * stats.bsize),
  }));
});
`.trim();

type ActivePlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;

type DiskSpaceObservation = ActivePlacement & {
  snapshot: SessionPlacementDiskSpace;
  runnerVersion: number;
};

function hasExactBinding(
  observation: ActivePlacement,
  placement: WorkerSessionPlacementRecord | undefined,
): placement is ActivePlacement {
  return (
    placement?.state === "active" &&
    placement.sessionId === observation.sessionId &&
    placement.generation === observation.generation &&
    placement.environmentId === observation.environmentId &&
    placement.activeOwnerEpoch === observation.activeOwnerEpoch
  );
}

function parseSafeByteCount(value: unknown, field: string): number {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw new Error(`Worker disk-space check returned an invalid ${field}`);
  }
  const parsed = BigInt(value);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Worker disk-space check ${field} exceeds the protocol limit`);
  }
  return Number(parsed);
}

function classifyDiskSpace(availableBytes: number, totalBytes: number) {
  const available = BigInt(availableBytes);
  const total = BigInt(totalBytes);
  const used = total - available;
  if (
    availableBytes < 100 * MIB ||
    (total > 0n && used * 100n >= total * 98n && availableBytes < GIB)
  ) {
    return "critical" as const;
  }
  if (
    availableBytes < 500 * MIB ||
    (total > 0n && used * 100n >= total * 95n && availableBytes < 5 * GIB)
  ) {
    return "warning" as const;
  }
  return "ok" as const;
}

function parseDiskSpaceProbe(stdout: string, observedAtMs: number): SessionPlacementDiskSpace {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error("Worker disk-space check returned invalid JSON");
  }
  if (!isRecord(value)) {
    throw new Error("Worker disk-space check returned an invalid result");
  }
  const availableBytes = parseSafeByteCount(value.availableBytes, "available byte count");
  const totalBytes = parseSafeByteCount(value.totalBytes, "total byte count");
  if (availableBytes > totalBytes) {
    throw new Error("Worker disk-space check returned more available bytes than total bytes");
  }
  return {
    status: classifyDiskSpace(availableBytes, totalBytes),
    availableBytes,
    totalBytes,
    observedAtMs,
  };
}

export function createWorkerPlacementDiskSpaceMonitor(params: {
  placements: Pick<WorkerSessionPlacementStore, "prepareMaintenancePlacements">;
  environments: Pick<WorkerEnvironmentService, "get" | "startTunnel">;
  runnerAvailability: Pick<WorkerPlacementRunnerAvailabilityReader, "read" | "version">;
  hasCurrentRunner: (deviceId: string) => boolean | undefined;
  warn: (message: string) => void;
}) {
  const observations = new Map<string, DiskSpaceObservation>();
  const failures = new Map<string, ActivePlacement & { attempts: number; retryAtMs: number }>();
  let observationVersion = 0;
  const newChanges = () => ({
    sessions: new Set<string>(),
    nodes: new Set<string>(),
    all: false,
    dueAtMs: Infinity,
  });
  let pending = newChanges();
  let nextSweepAtMs = Infinity;
  let lastRunnerVersion = -1;

  const invalidate = (
    change:
      | "all"
      | "inventory"
      | { sessionId: string }
      | { nodeId: string; runnerVersion?: number } = "all",
  ) => {
    pending.dueAtMs = Math.min(pending.dueAtMs, Date.now() + PROBE_RETRY.initialMs);
    if (typeof change === "string") {
      pending.all ||= change === "all";
    } else if ("sessionId" in change) {
      pending.sessions.add(change.sessionId);
    } else {
      pending.nodes.add(change.nodeId);
      if (change.runnerVersion === lastRunnerVersion + 1) {
        lastRunnerVersion = change.runnerVersion;
      }
    }
  };

  const captureRunnerVersion = () => {
    const version = params.runnerAvailability.version();
    if (lastRunnerVersion !== version) {
      invalidate();
      lastRunnerVersion = version;
    }
    return version;
  };

  const read: WorkerPlacementDiskSpaceReader["read"] = (placement) => {
    const observation = observations.get(placement.sessionId);
    return observation && hasExactBinding(observation, placement)
      ? observation.snapshot
      : undefined;
  };

  const isRunnerOffline = (placement: ActivePlacement): boolean => {
    const environment = params.environments.get(placement.environmentId);
    if (
      !environment ||
      environment.environmentId !== placement.environmentId ||
      environment.sshEndpoint
    ) {
      return false;
    }
    const device = params.runnerAvailability.read(placement, environment);
    if (device) {
      return device.status === "offline";
    }
    const deviceId = getNodeBundleTunnelDeviceId(environment);
    return (
      deviceId !== undefined &&
      isExactAttachedEnvironment(environment, placement) &&
      params.hasCurrentRunner(deviceId) === false
    );
  };

  const failureFor = (placement: ActivePlacement) => {
    const failure = failures.get(placement.sessionId);
    return failure && hasExactBinding(failure, placement) ? failure : undefined;
  };

  const probeAt = (placement: ActivePlacement, runnerVersion: number, floor = 0) => {
    const failure = failureFor(placement);
    if (failure?.retryAtMs === Infinity || isRunnerOffline(placement)) {
      return Infinity;
    }
    if (failure) {
      return failure.retryAtMs;
    }
    const observation = observations.get(placement.sessionId);
    return observation &&
      hasExactBinding(observation, placement) &&
      observation.updatedAtMs === placement.updatedAtMs &&
      observation.runnerVersion === runnerVersion
      ? Math.max(floor, observation.snapshot.observedAtMs + IDLE_DISK_SPACE_REFRESH_MS)
      : floor;
  };

  const probe = async (
    placement: ActivePlacement,
    runnerVersion: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    if (Date.now() < probeAt(placement, runnerVersion)) {
      return;
    }
    const tunnel = await params.environments.startTunnel({
      environmentId: placement.environmentId,
      ownerEpoch: placement.activeOwnerEpoch,
      authorize: () => signal?.throwIfAborted(),
    });
    signal?.throwIfAborted();
    const result = await tunnel.runWorkspaceCommand({
      signal,
      transportRetry: "idempotent",
      argv: ["node", "-e", REMOTE_DISK_SPACE_PROBE_JS, placement.remoteWorkspaceDir],
      timeoutMs: DISK_SPACE_PROBE_TIMEOUT_MS,
    });
    signal?.throwIfAborted();
    if (result.termination !== "exit" || result.code !== 0) {
      throw new Error("Worker disk-space check command failed");
    }
    const snapshot = parseDiskSpaceProbe(
      result.stdout,
      Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Date.now()))),
    );
    const candidate = { ...placement, snapshot, runnerVersion } satisfies DiskSpaceObservation;
    const previous = read(placement);
    failures.delete(placement.sessionId);
    observations.set(placement.sessionId, candidate);
    if (
      !previous ||
      previous.availableBytes !== snapshot.availableBytes ||
      previous.totalBytes !== snapshot.totalBytes ||
      previous.observedAtMs !== snapshot.observedAtMs
    ) {
      observationVersion += 1;
    }
    if (previous?.status !== snapshot.status && (previous || snapshot.status !== "ok")) {
      emitSessionLifecycleEvent({
        sessionKey: placement.sessionKey,
        agentId: placement.agentId,
        reason: "worker-disk-space",
      });
    }
  };

  const runSweep = async (
    changes: ReturnType<typeof newChanges>,
    runnerVersion: number,
    signal?: AbortSignal,
  ) => {
    const inventory = await params.placements.prepareMaintenancePlacements();
    const activeBySession = new Map<string, ActivePlacement>();
    try {
      for (const placement of inventory.placements) {
        if (
          placement.state === "active" &&
          placement.generation > (activeBySession.get(placement.sessionId)?.generation ?? -1)
        ) {
          activeBySession.set(placement.sessionId, placement);
        }
      }
    } finally {
      inventory.release();
    }
    if (signal?.aborted) {
      return undefined;
    }
    for (const [sessionId, observation] of observations) {
      if (!hasExactBinding(observation, activeBySession.get(sessionId))) {
        observations.delete(sessionId);
        observationVersion += 1;
      }
    }
    for (const [sessionId, failure] of failures) {
      if (!hasExactBinding(failure, activeBySession.get(sessionId))) {
        failures.delete(sessionId);
        continue;
      }
      if (failure.retryAtMs === Infinity) {
        continue;
      }
      const environment = changes.nodes.size
        ? params.environments.get(failure.environmentId)
        : undefined;
      if (
        changes.all ||
        changes.sessions.has(sessionId) ||
        (environment?.nodeDeviceId &&
          !environment.sshEndpoint &&
          changes.nodes.has(environment.nodeDeviceId))
      ) {
        failure.retryAtMs = 0;
      }
    }
    changes.all = false;
    changes.sessions.clear();
    changes.nodes.clear();
    const active = [...activeBySession.values()];
    const tasks = active.map((placement) => () => probe(placement, runnerVersion, signal));
    await runTasksWithConcurrency({
      tasks,
      limit: DISK_SPACE_PROBE_CONCURRENCY,
      onTaskError: (error, index) => {
        if (signal?.aborted) {
          return;
        }
        const placement = active[index];
        if (!placement) {
          return;
        }
        const { sessionId } = placement;
        const attempts = (failureFor(placement)?.attempts ?? 0) + 1;
        const delay =
          error instanceof StaleWorkerBuildError ? Infinity : computeBackoff(PROBE_RETRY, attempts);
        failures.set(sessionId, { ...placement, attempts, retryAtMs: Date.now() + delay });
        if (attempts === 1 || delay === Infinity) {
          params.warn(
            `Worker disk-space check failed (${sessionId}): ${formatErrorMessage(error)}`,
          );
        }
      },
    });
    if (signal?.aborted) {
      return undefined;
    }
    const floor = Date.now() + PROBE_RETRY.initialMs;
    return Math.min(
      Infinity,
      ...active.map((placement) => probeAt(placement, runnerVersion, floor)),
    );
  };

  const sweep = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return;
    }
    const runnerVersion = captureRunnerVersion();
    const now = Date.now();
    if (pending.dueAtMs === Infinity && now < nextSweepAtMs) {
      return;
    }
    const changes = pending;
    pending = newChanges();
    if (nextSweepAtMs <= now) {
      nextSweepAtMs = now + PROBE_RETRY.initialMs;
    }
    let deadline: number | undefined;
    try {
      deadline = await runSweep(changes, runnerVersion, signal);
    } finally {
      if (deadline === undefined) {
        changes.sessions.forEach((id) => pending.sessions.add(id));
        changes.nodes.forEach((id) => pending.nodes.add(id));
        pending.all ||= changes.all;
        pending.dueAtMs = Math.min(
          pending.dueAtMs,
          now + PROBE_RETRY.initialMs,
          changes.dueAtMs > now ? changes.dueAtMs : Infinity,
        );
      } else {
        nextSweepAtMs = deadline;
      }
    }
  };

  return {
    read,
    sweep,
    invalidate,
    nextSweepAtMs() {
      captureRunnerVersion();
      return Math.min(nextSweepAtMs, pending.dueAtMs);
    },
    version: () => observationVersion,
  };
}
