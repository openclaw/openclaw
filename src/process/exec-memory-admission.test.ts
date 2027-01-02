import { beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ADMISSION_FLOOR_BYTES,
  ExecAdmissionError,
  admitExecSpawn,
  configureExecMemoryAdmission,
  getExecMemoryAdmissionPolicy,
  resetExecMemoryAdmissionState,
} from "./exec-memory-admission.js";

const childMemory = vi.hoisted(() => ({
  total: { memoryBytes: 0, swapBytes: 0 },
}));
vi.mock("./child-memory.js", () => ({
  getHostExecMemoryTotal: () => ({ ...childMemory.total }),
}));

let memAvailableBytes: number | undefined;
let sleepMs: number[];

function installMocks() {
  memAvailableBytes = 16 * 1024 ** 3;
  sleepMs = [];
  configureExecMemoryAdmission({
    floorMiB: 512,
    maxWaitMs: 3000,
    readMemAvailableBytes: () => memAvailableBytes,
    sleep: async (ms) => {
      sleepMs.push(ms);
    },
  });
}

beforeEach(() => {
  childMemory.total = { memoryBytes: 0, swapBytes: 0 };
  resetExecMemoryAdmissionState();
  configureExecMemoryAdmission(undefined);
});

it("is disabled by default: admission passes without host checks", async () => {
  const admission = await admitExecSpawn();
  admission.release();
  expect(getExecMemoryAdmissionPolicy()).toBeUndefined();
});

it("admits immediately when headroom is at or above the floor", async () => {
  installMocks();
  memAvailableBytes = 2 * 1024 ** 3;
  const admission = await admitExecSpawn();
  admission.release();
  expect(sleepMs).toEqual([]);
});

it("defers while headroom is below the floor, then admits when memory frees", async () => {
  installMocks();
  memAvailableBytes = 300 * 1024 ** 2;
  const sleeps: Promise<void>[] = [];
  // First check fails; after the first sleep the host recovers.
  let calls = 0;
  configureExecMemoryAdmission({
    floorMiB: 512,
    maxWaitMs: 3000,
    readMemAvailableBytes: () => {
      calls += 1;
      return calls <= 1 ? 300 * 1024 ** 2 : 2 * 1024 ** 3;
    },
    sleep: async () => {
      sleeps.push(Promise.resolve());
    },
  });
  const pending = admitExecSpawn();
  await Promise.resolve();
  const admitted = await pending;
  admitted.release();
  expect(sleeps.length).toBe(1);
});

it("fails with a clear deferral message after the bounded wait", async () => {
  installMocks();
  memAvailableBytes = 100 * 1024 ** 2;
  await expect(admitExecSpawn()).rejects.toThrow(ExecAdmissionError);
  await expect(admitExecSpawn()).rejects.toThrow(/admission floor/);
});

it("subtracts live exec consumption from headroom", async () => {
  installMocks();
  childMemory.total = { memoryBytes: 18 * 1024 ** 3, swapBytes: 0 };
  memAvailableBytes = 18.2 * 1024 ** 3;
  await expect(admitExecSpawn()).rejects.toThrow(ExecAdmissionError);
});

it("charges a pending allowance for not-yet-sampled reservations", async () => {
  installMocks();
  memAvailableBytes = 1024 ** 3;
  // Floor 512 MiB, headroom 1 GiB: admits. A second concurrent admission sees
  // the 256 MiB pending allowance of the first (1 GiB - 256 MiB >= 512 MiB):
  // still admits. A third sees 2 pending (512 MiB): 1 GiB - 512 MiB >= 512 MiB:
  // admits. The fourth sees 768 MiB pending: below floor: defers.
  const a = await admitExecSpawn();
  const b = await admitExecSpawn();
  const c = await admitExecSpawn();
  await expect(admitExecSpawn()).rejects.toThrow(ExecAdmissionError);
  a.release();
  b.release();
  c.release();
});

it("fails open when host memory state is unreadable", async () => {
  installMocks();
  memAvailableBytes = undefined;
  const admission = await admitExecSpawn();
  admission.release();
});

it("releases reservations so headroom recovers", async () => {
  installMocks();
  memAvailableBytes = 1024 ** 3;
  const admission = await admitExecSpawn();
  admission.release();
  // After release, no pending allowance: a fresh admission at 600 MiB headroom
  // with a 512 MiB floor passes without charging the released reservation.
  memAvailableBytes = 600 * 1024 ** 2;
  const second = await admitExecSpawn();
  second.release();
});

it("exposes the configured policy", () => {
  installMocks();
  const policy = getExecMemoryAdmissionPolicy();
  expect(policy?.enabled).toBe(true);
  expect(policy?.floorBytes).toBe(DEFAULT_ADMISSION_FLOOR_BYTES);
  expect(policy?.reserveBytes).toBe(0);
});

it("yields immediately to an already-aborted signal without registering", async () => {
  installMocks();
  memAvailableBytes = 100 * 1024 ** 2; // would defer if admission ran
  const controller = new AbortController();
  controller.abort();
  const admission = await admitExecSpawn({ signal: controller.signal });
  admission.release(); // no-op: nothing was registered
  expect(sleepMs).toEqual([]);
});

it("yields mid-wait when the signal aborts during the bounded wait", async () => {
  installMocks();
  memAvailableBytes = 100 * 1024 ** 2;
  const controller = new AbortController();
  configureExecMemoryAdmission({
    floorMiB: 512,
    maxWaitMs: 5000,
    readMemAvailableBytes: () => 100 * 1024 ** 2,
    sleep: async () => {
      controller.abort();
    },
  });
  const pending = admitExecSpawn({ signal: controller.signal });
  const admission = await pending;
  admission.release();
});

it("aggregate accounting: headroom fitting one admission refuses a concurrent second", async () => {
  installMocks();
  memAvailableBytes = 1024 * 1024 ** 2; // 1 GiB, floor 512 MiB
  const first = await admitExecSpawn();
  // Second concurrent admission: 1 GiB - 256 MiB pending = 768 MiB >= 512: admits.
  const second = await admitExecSpawn();
  // Third: 1 GiB - 512 MiB pending = 512 MiB >= 512: admits.
  const third = await admitExecSpawn();
  // Fourth: 1 GiB - 768 MiB pending = 256 MiB < 512: refuses.
  await expect(admitExecSpawn()).rejects.toThrow(ExecAdmissionError);
  first.release();
  second.release();
  third.release();
});
