import fs from "node:fs/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  acquireFileLock,
  FILE_LOCK_STALE_ERROR_CODE,
  FILE_LOCK_TIMEOUT_ERROR_CODE,
  type FileLockHandle,
} from "openclaw/plugin-sdk/file-lock";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

const WHATSAPP_CONNECTION_OWNER_BUSY_CODE = "whatsapp_connection_owner_busy";

export class WhatsAppConnectionOwnerBusyError extends Error {
  readonly code = WHATSAPP_CONNECTION_OWNER_BUSY_CODE;

  constructor(
    public readonly authDir: string,
    options?: ErrorOptions,
  ) {
    super(
      "WhatsApp connection is locked. If no other process is using it, run openclaw doctor for recovery steps.",
      options,
    );
    this.name = "WhatsAppConnectionOwnerBusyError";
  }
}

export type WhatsAppConnectionOwnerLease = Pick<FileLockHandle, "release">;

const OWNER_LOCK_STALE_MS = 5 * 60_000;
const GATEWAY_LOCAL_OWNER_WAIT_MS = 150_000;

type ProcessOwner = {
  released: Promise<void>;
  resolveReleased: () => void;
};

const processOwners = new Map<string, ProcessOwner>();

function ownershipCancelledError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error
    ? reason
    : new Error(
        "WhatsApp connection ownership cancelled",
        reason === undefined ? {} : { cause: reason },
      );
}

async function reserveProcessOwner(params: {
  authDir: string;
  ownerPath: string;
  signal?: AbortSignal;
  localOwnerWaitMs?: number;
}): Promise<ProcessOwner> {
  const deadline =
    params.localOwnerWaitMs === undefined ? undefined : performance.now() + params.localOwnerWaitMs;
  while (true) {
    if (params.signal?.aborted) {
      throw ownershipCancelledError(params.signal);
    }
    const current = processOwners.get(params.ownerPath);
    if (!current) {
      const released = createDeferred<void>();
      const owner: ProcessOwner = {
        released: released.promise,
        resolveReleased: released.resolve,
      };
      processOwners.set(params.ownerPath, owner);
      return owner;
    }
    const remainingMs = deadline === undefined ? 0 : deadline - performance.now();
    if (remainingMs <= 0) {
      throw new WhatsAppConnectionOwnerBusyError(params.authDir);
    }
    const outcome = await raceWithTimeout(
      current.released.then(() => "released" as const),
      Math.ceil(remainingMs),
      (): "timed_out" | "aborted" => "timed_out",
      { ref: false, signal: params.signal, onAbort: () => "aborted" },
    );
    if (outcome === "aborted") {
      throw ownershipCancelledError(params.signal);
    }
    if (outcome === "timed_out") {
      throw new WhatsAppConnectionOwnerBusyError(params.authDir);
    }
  }
}

function abandonProcessOwner(ownerPath: string, owner: ProcessOwner): void {
  if (processOwners.get(ownerPath) !== owner) {
    return;
  }
  processOwners.delete(ownerPath);
  owner.resolveReleased();
}

async function acquireOwnerLease(params: {
  authDir: string;
  retryTimeoutMs: number;
  defaultRetries: number;
  signal?: AbortSignal;
  localOwnerWaitMs?: number;
}): Promise<WhatsAppConnectionOwnerLease> {
  const resolvedOwnerPath = resolveUserPath(params.authDir);
  await fs.mkdir(resolvedOwnerPath, { recursive: true });
  const ownerPath = await fs.realpath(resolvedOwnerPath);
  const processOwner = await reserveProcessOwner({
    authDir: params.authDir,
    ownerPath,
    signal: params.signal,
    localOwnerWaitMs: params.localOwnerWaitMs,
  });
  const acquire = (signal: AbortSignal | undefined, maxRetries: number) =>
    acquireReservedOwner(params.authDir, ownerPath, processOwner, signal, maxRetries);
  if (!params.retryTimeoutMs) {
    return acquire(params.signal, params.defaultRetries);
  }
  const budget = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, budget.signal]) : budget.signal;
  return raceWithTimeout(
    () => acquire(signal, Infinity),
    params.retryTimeoutMs,
    () => {
      const error = new WhatsAppConnectionOwnerBusyError(params.authDir);
      budget.abort(error);
      throw error;
    },
    {
      ref: false,
      signal: params.signal,
      onAbort: () => {
        throw ownershipCancelledError(params.signal);
      },
    },
  );
}

async function acquireReservedOwner(
  authDir: string,
  ownerPath: string,
  processOwner: ProcessOwner,
  signal: AbortSignal | undefined,
  maxRetries: number,
): Promise<WhatsAppConnectionOwnerLease> {
  const assertCanAcquire = () => {
    if (signal?.aborted) {
      throw ownershipCancelledError(signal);
    }
  };
  let fileLock: FileLockHandle;
  let attempt = 0;
  try {
    while (true) {
      assertCanAcquire();
      try {
        fileLock = await acquireFileLock(ownerPath, {
          retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
          stale: OWNER_LOCK_STALE_MS,
          staleRecovery: "remove-if-unchanged",
          assertAcquireAllowed: assertCanAcquire,
        });
        break;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== FILE_LOCK_TIMEOUT_ERROR_CODE || attempt >= maxRetries) {
          if (code === FILE_LOCK_TIMEOUT_ERROR_CODE || code === FILE_LOCK_STALE_ERROR_CODE) {
            throw new WhatsAppConnectionOwnerBusyError(authDir, { cause: error });
          }
          throw error;
        }
        const delayMs = Math.min(100 * 1.5 ** attempt, 1_000);
        attempt += 1;
        await sleepWithAbort(delayMs, signal).catch(() => {
          throw ownershipCancelledError(signal);
        });
      }
    }
  } catch (error) {
    abandonProcessOwner(ownerPath, processOwner);
    throw error;
  }
  let releasePromise: Promise<void> | null = null;
  const lease = {
    release: async () => {
      if (!releasePromise) {
        releasePromise = fileLock
          .release()
          .then(() => {
            abandonProcessOwner(ownerPath, processOwner);
          })
          .catch((releaseError: unknown) => {
            releasePromise = null;
            throw releaseError;
          });
      }
      await releasePromise;
    },
  };
  if (signal?.aborted) {
    await lease.release();
    throw ownershipCancelledError(signal);
  }
  return lease;
}

export async function acquireWhatsAppGatewayConnectionOwner(
  authDir: string,
  signal?: AbortSignal,
  cfg?: OpenClawConfig,
): Promise<WhatsAppConnectionOwnerLease> {
  return await acquireOwnerLease({
    authDir,
    signal,
    defaultRetries: 150,
    retryTimeoutMs: resolveTimeoutMs("plugin.whatsapp.owner.gateway-retry", 0, cfg),
    localOwnerWaitMs: resolveTimeoutMs(
      "plugin.whatsapp.owner.local",
      GATEWAY_LOCAL_OWNER_WAIT_MS,
      cfg,
    ),
  });
}

export async function acquireWhatsAppStandaloneConnectionOwner(
  authDir: string,
  cfg?: OpenClawConfig,
): Promise<WhatsAppConnectionOwnerLease> {
  return await acquireOwnerLease({
    authDir,
    defaultRetries: 3,
    retryTimeoutMs: resolveTimeoutMs("plugin.whatsapp.owner.standalone-retry", 0, cfg),
  });
}
