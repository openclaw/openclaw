import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import {
  observePostgresReader,
  postgresReaderStatus,
  shouldProbePostgresReader,
} from "../../infra/database-engine/postgres-reader-status.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  executeExistingOpenClawStateRead,
  hasActiveOpenClawStateDatabaseReadSnapshot,
} from "../../state/openclaw-state-db-readonly.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { resolveChannelIngressStateEnv } from "./ingress-queue-client.js";
import { channelIngressHealthCache } from "./ingress-queue-health-cache.js";
import type {
  ChannelIngressFailedHealth,
  ChannelIngressHealthErrors,
  ChannelIngressPressureHealth,
} from "./ingress-queue-read-contract.js";

export async function countFailedChannelIngressQueueEntries(
  stateDir?: string,
): Promise<ChannelIngressFailedHealth[]> {
  const reply = await executeExistingOpenClawStateRead(
    { env: resolveChannelIngressStateEnv(stateDir) },
    { type: "channelIngress.failedHealth" },
  );
  if (!reply) {
    return [];
  }
  return reply.result;
}

export type ChannelIngressQueueHealth = {
  expiresAt?: number;
  failed: ChannelIngressFailedHealth[];
  pressure: ChannelIngressPressureHealth[];
  errors?: ChannelIngressHealthErrors;
};

export async function countChannelIngressQueueHealth(
  stateDir?: string,
  context?: OpenClawStateWorkerContext,
  writerOnly = false,
): Promise<ChannelIngressQueueHealth> {
  const config = getDatabaseEngineInput("state");
  const reader = config?.reader;
  const options = { env: resolveChannelIngressStateEnv(stateDir) };
  const eligible =
    reader &&
    !writerOnly &&
    !config.readOnly &&
    !hasActiveOpenClawStateDatabaseReadSnapshot(options);
  const shared = context ? channelIngressHealthCache(context) : undefined;
  const cache = reader ? undefined : shared;
  const now = Date.now();
  const started = performance.now();
  const cached = shared?.replica;
  if (
    eligible &&
    cached &&
    started < cached.expiresAt &&
    now < (cached.pressure.nextClaimExpiryAtMs ?? Infinity)
  ) {
    return {
      failed: cached.failed,
      pressure: cached.pressure.pressure,
      expiresAt: cached.expiresAt,
    };
  }
  const failed = cache?.failed;
  const pressure =
    cache?.pressure &&
    now >= cache.pressure.readAtMs &&
    now < (cache.pressure.nextClaimExpiryAtMs ?? Infinity)
      ? cache.pressure.pressure
      : undefined;
  if (failed && pressure) {
    return { failed, pressure };
  }
  try {
    const reply = await executeExistingOpenClawStateRead(options, {
      type: "channelIngress.health",
      input: {
        now,
        failed: !failed,
        pressure: !pressure,
        ...(eligible && shouldProbePostgresReader(reader) ? { useReader: true } : {}),
      },
    });
    if (!reply) {
      return { failed: failed ?? [], pressure: pressure ?? [] };
    }
    const status = reply.result.reader;
    if (reader && writerOnly) {
      const last = postgresReaderStatus(reader);
      if (last.routing === "reader") {
        observePostgresReader(reader, { ...last, routing: "writer", reason: "expired" });
      }
    }
    if (reader && status) {
      observePostgresReader(reader, status);
      if (status.routing === "reader" && reply.result.failed && reply.result.pressure) {
        const expiresAt =
          started +
          Math.min(
            reader.maxLagMs - (status.lagMs ?? reader.maxLagMs),
            (reply.result.pressure.nextClaimExpiryAtMs ?? Infinity) - now,
          );
        const snapshot = {
          failed: reply.result.failed,
          pressure: reply.result.pressure,
          expiresAt,
        };
        if (shared) {
          shared.replica = snapshot;
        }
        return { failed: snapshot.failed, pressure: snapshot.pressure.pressure, expiresAt };
      }
    }
    if (cache) {
      if (reply.result.failed) {
        cache.failed = reply.result.failed;
      }
      if (reply.result.pressure) {
        cache.pressure = { ...reply.result.pressure, readAtMs: now };
      }
    }
    return {
      failed: reply.result.failed ?? failed ?? [],
      pressure: reply.result.pressure?.pressure ?? pressure ?? [],
      errors: reply.result.errors,
    };
  } catch (error) {
    const message = formatErrorMessage(error);
    return {
      failed: failed ?? [],
      pressure: pressure ?? [],
      errors: {
        ...(!failed ? { failed: message } : {}),
        ...(!pressure ? { pressure: message } : {}),
      },
    };
  }
}
