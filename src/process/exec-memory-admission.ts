// Co-tenant-aware memory admission for agent exec spawns.
//
// Generic mechanism: reserve host memory for consumers outside the gateway
// (inference engines, desktop sessions, containers) and defer new exec spawns
// while free RAM — net of live exec consumption and reservations not yet
// sampled — sits below the floor. The gate is host-state only: no command
// inspection, no command-name matching. Lightweight commands pass instantly on
// any healthy host because the floor is small.
//
// Guarantees:
// - Atomic check-and-register: the headroom check and reservation registration
//   happen in one synchronous block (single-threaded event loop; no await in
//   between), so concurrent admissions cannot both pass the same headroom.
// - Bounded wait: at most maxWaitMs, then a clear failure. No automatic retry;
//   the caller decides whether to retry.
// - No deadlock: no lock is held while waiting; concurrent spawns wait
//   independently and each re-checks host state after every sleep.
// - Release: explicit release when the spawn settles or is cancelled (finally),
//   plus a bounded-age sweep at every admission. Completion, cancellation,
//   timeout and abnormal termination all settle the spawn wrapper, which
//   releases; the sweep bounds registry growth in pathological cases.
// - Fail-open on unreadable host state: a meminfo read failure must never
//   block execution (the sampling budget and cgroup ceilings remain).

import { readFileSync } from "node:fs";
import { getHostExecMemoryTotal } from "./child-memory.js";

export const DEFAULT_ADMISSION_FLOOR_BYTES = 512 * 1024 ** 2;
export const DEFAULT_ADMISSION_MAX_WAIT_MS = 120_000;
const PENDING_ALLOWANCE_BYTES = 256 * 1024 ** 2;
const PENDING_ALLOWANCE_CAP_BYTES = 1024 ** 3;
const PENDING_SAMPLE_WINDOW_MS = 10_000;
const RETRY_INTERVAL_MS = 1_000;
const RESERVATION_SWEEP_MARGIN_MS = 120_000;

export type ExecAdmissionPolicyInput = {
  reserveMiB?: number;
  floorMiB?: number;
  maxWaitMs?: number;
  readMemAvailableBytes?: () => number | undefined;
  sleep?: (ms: number) => Promise<void>;
};

export type ExecAdmissionPolicy = {
  reserveBytes: number;
  floorBytes: number;
  maxWaitMs: number;
  enabled: boolean;
};

let policy: ExecAdmissionPolicy | undefined;
let readMemAvailableBytes: () => number | undefined = readMemAvailableFromProc;
let sleepImpl: (ms: number) => Promise<void> = (ms) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

export function configureExecMemoryAdmission(input?: ExecAdmissionPolicyInput): void {
  if (!input || (input.reserveMiB == null && input.floorMiB == null && input.maxWaitMs == null)) {
    policy = undefined;
    return;
  }
  policy = {
    reserveBytes: input.reserveMiB != null ? input.reserveMiB * 1024 ** 2 : 0,
    floorBytes: input.floorMiB != null ? input.floorMiB * 1024 ** 2 : DEFAULT_ADMISSION_FLOOR_BYTES,
    maxWaitMs: input.maxWaitMs ?? DEFAULT_ADMISSION_MAX_WAIT_MS,
    enabled: true,
  };
  if (input.readMemAvailableBytes) {
    readMemAvailableBytes = input.readMemAvailableBytes;
  }
  if (input.sleep) {
    sleepImpl = input.sleep;
  }
}

export function getExecMemoryAdmissionPolicy(): ExecAdmissionPolicy | undefined {
  return policy;
}

type Reservation = { registeredAt: number };
let nextReservationId = 1;
const reservations = new Map<number, Reservation>();

/** Test-only: clears reservation state so tests are order-independent. */
export function resetExecMemoryAdmissionState(): void {
  reservations.clear();
  nextReservationId = 1;
}

function readMemAvailableFromProc(): number | undefined {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+)/mu.exec(text);
    if (!match) {
      return undefined;
    }
    return Number(match[1]) * 1024;
  } catch {
    return undefined;
  }
}

function sweepReservations(maxWaitMs: number): void {
  const maxAge = maxWaitMs + RESERVATION_SWEEP_MARGIN_MS;
  const now = Date.now();
  for (const [id, reservation] of reservations) {
    if (now - reservation.registeredAt > maxAge) {
      reservations.delete(id);
    }
  }
}

function pendingAllowanceBytes(): number {
  const now = Date.now();
  let pending = 0;
  for (const reservation of reservations.values()) {
    if (now - reservation.registeredAt < PENDING_SAMPLE_WINDOW_MS) {
      pending += 1;
    }
  }
  return Math.min(pending * PENDING_ALLOWANCE_BYTES, PENDING_ALLOWANCE_CAP_BYTES);
}

export type ExecAdmission = { release: () => void };

export class ExecAdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecAdmissionError";
  }
}

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

export type ExecAdmissionOptions = { signal?: AbortSignal };

export async function admitExecSpawn(opts?: ExecAdmissionOptions): Promise<ExecAdmission> {
  const current = policy;
  if (!current?.enabled) {
    return { release: () => {} };
  }
  const floor = current.floorBytes;
  let waitedMs = 0;
  for (;;) {
    // Cancellation wins over admission: yield immediately and let the caller's
    // existing cancellation path handle the run; nothing is registered.
    if (opts?.signal?.aborted) {
      return { release: () => {} };
    }
    sweepReservations(current.maxWaitMs);
    const available = readMemAvailableBytes();
    if (available == null) {
      return { release: () => {} };
    }
    const liveExec = getHostExecMemoryTotal().memoryBytes;
    const pending = pendingAllowanceBytes();
    const headroom = available - liveExec - pending;
    if (headroom >= floor) {
      const id = nextReservationId++;
      reservations.set(id, { registeredAt: Date.now() });
      return {
        release: () => {
          reservations.delete(id);
        },
      };
    }
    if (waitedMs >= current.maxWaitMs) {
      throw new ExecAdmissionError(
        `exec deferred: host free RAM ${formatMiB(available)} minus live exec ${formatMiB(liveExec)} ` +
          `and ${formatMiB(pending)} not-yet-sampled leaves ${formatMiB(headroom)}, below the ` +
          `${formatMiB(floor)} admission floor (co-tenant reserve ${formatMiB(current.reserveBytes)}). ` +
          `Waited ${Math.round(waitedMs / 1000)}s. Retry when host memory frees, or route heavy work ` +
          `through the development slice (scripts/devrun).`,
      );
    }
    await sleepImpl(RETRY_INTERVAL_MS);
    waitedMs += RETRY_INTERVAL_MS;
  }
}
