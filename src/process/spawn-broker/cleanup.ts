import { setTimeout as delay } from "node:timers/promises";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import {
  getProcessInstanceStartTime,
  isPidDefinitelyDead,
  isPidDefinitelyDeadAsync,
} from "../../shared/pid-alive.js";
import {
  isDeniedProcessGroupProbe,
  isProcessGroupGone,
  isProcessGroupGoneAsync,
  isProcessGroupGoneByKernel,
} from "../child-process-tree.js";
import { readCommandProcessStartTime } from "../command-process-identity.js";
import { killProcessTree } from "../kill-tree.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../supervisor/cancellation-policy.js";
import {
  isOwnProcfs,
  isOwnProcfsAsync,
  readLiveProcessGroups,
  readProcessGroupMembers,
  readLinuxProcessGroupMembersAsync,
  readLinuxProcessGroupMemberAsync,
} from "../supervisor/service-child-group-ownership.js";
import { SpawnBrokerError } from "./protocol.js";

export type BrokerChildGroupIdentity = {
  pid: number;
  startedAt: number | null;
  isLeaderAlive?: () => boolean;
};

export function isBrokerChildGroupAlive(
  identity: BrokerChildGroupIdentity,
  liveGroups: () => ReadonlySet<number> | undefined = readLiveProcessGroups,
): boolean {
  if (isProcessGroupGone(identity.pid)) {
    return false;
  }
  const current = getProcessInstanceStartTime(identity.pid);
  if (identity.isLeaderAlive) {
    if (identity.isLeaderAlive()) {
      return identity.startedAt === null || current === null || current === identity.startedAt;
    }
    if (!isPidDefinitelyDead(identity.pid)) {
      return false;
    }
    if (liveGroups()?.has(identity.pid) === false) {
      return false;
    }
    return identity.startedAt === null || current === null || current === identity.startedAt;
  }
  if (identity.startedAt === null || (current === null && !isPidDefinitelyDead(identity.pid))) {
    throw new SpawnBrokerError(
      `Spawn broker group leader identity is unavailable for pid=${identity.pid}`,
    );
  }
  return current === null || current === identity.startedAt;
}

function signalRevalidatedGroupMembers(
  pgid: number,
  signal: NodeJS.Signals,
  {
    snapshot,
    signaled,
  }: { snapshot: readonly { pid: number; pgid: number }[]; signaled: Map<string, NodeJS.Signals> },
): number {
  if (!isOwnProcfs()) {
    throw new SpawnBrokerError(
      "Spawn broker cannot verify the process table belongs to its PID namespace",
    );
  }
  const pending = snapshot.filter(
    (member) =>
      member.pid !== process.pid && member.pgid === pgid && !isPidDefinitelyDead(member.pid),
  );
  if (!pending.length) {
    return 0;
  }
  const identities = new Map(
    pending.map((member) => [member.pid, getProcessInstanceStartTime(member.pid)]),
  );
  let failure: { error: unknown } | undefined;
  for (const member of readProcessGroupMembers(1000)) {
    if (member.pid === process.pid || member.pgid !== pgid || !identities.has(member.pid)) {
      continue;
    }
    const identity = identities.get(member.pid);
    if (identity === null) {
      if (!isPidDefinitelyDead(member.pid)) {
        throw new SpawnBrokerError(
          `Spawn broker cannot identify remaining group member pid=${member.pid}`,
        );
      }
      continue;
    }
    if (getProcessInstanceStartTime(member.pid) !== identity) {
      continue;
    }
    const key = `${member.pid}:${identity}`;
    if (signaled.get(key) === signal) {
      continue;
    }
    try {
      process.kill(member.pid, signal);
    } catch (error) {
      if (extractErrorCode(error) !== "ESRCH") {
        failure ??= { error };
        continue;
      }
    }
    signaled.set(key, signal);
  }
  if (failure) {
    throw failure.error;
  }
  return pending.length;
}

async function signalRevalidatedGroupMembersAsync(
  pgid: number,
  currentSignal: () => NodeJS.Signals | undefined,
  {
    snapshot,
    signaled,
  }: { snapshot: readonly { pid: number; pgid: number }[]; signaled: Map<string, NodeJS.Signals> },
): Promise<number> {
  if (!(await isOwnProcfsAsync())) {
    throw new SpawnBrokerError(
      "Spawn broker cannot verify the process table belongs to its PID namespace",
    );
  }
  const identities = new Map<number, number | null>();
  for (const member of snapshot) {
    if (
      member.pid !== process.pid &&
      member.pgid === pgid &&
      !(await isPidDefinitelyDeadAsync(member.pid))
    ) {
      identities.set(member.pid, await readCommandProcessStartTime(member.pid, { instance: true }));
    }
  }
  if (!identities.size) {
    return 0;
  }
  let failure: { error: unknown } | undefined;
  for await (const member of readLinuxProcessGroupMembersAsync(1000)) {
    if (member.pid === process.pid || member.pgid !== pgid || !identities.has(member.pid)) {
      continue;
    }
    const identity = identities.get(member.pid);
    if (identity === null) {
      if (!(await isPidDefinitelyDeadAsync(member.pid))) {
        throw new SpawnBrokerError(
          `Spawn broker cannot identify remaining group member pid=${member.pid}`,
        );
      }
      continue;
    }
    const current = await readLinuxProcessGroupMemberAsync(member.pid).catch(() => undefined);
    const signal = currentSignal();
    if (!signal) {
      return identities.size;
    }
    if (!current || current.pgid !== pgid || current.startedAt !== identity) {
      continue;
    }
    const key = `${member.pid}:${identity}`;
    if (signaled.get(key) === signal) {
      continue;
    }
    try {
      process.kill(member.pid, signal);
    } catch (error) {
      if (extractErrorCode(error) !== "ESRCH") {
        failure ??= { error };
        continue;
      }
    }
    signaled.set(key, signal);
  }
  if (failure) {
    throw failure.error;
  }
  return identities.size;
}

export function terminateRetainedProcessGroup(
  identity: BrokerChildGroupIdentity,
  initialSignal: "SIGTERM" | "SIGKILL" = "SIGTERM",
) {
  let retired = false;
  let forced = false;
  let delivered = false;
  let signalError: unknown;
  let denied: unknown;
  let phase: "SIGTERM" | "SIGKILL" = "SIGTERM";
  const signaled = new Map<string, NodeJS.Signals>();
  const signalMembers = () => {
    try {
      signalRevalidatedGroupMembers(identity.pid, phase, {
        snapshot: [...readProcessGroupMembers(1000)],
        signaled,
      });
    } catch (error) {
      signalError = error;
    }
  };
  const signal = (value: "SIGTERM" | "SIGKILL") => {
    if (retired) {
      return;
    }
    if (!isBrokerChildGroupAlive(identity)) {
      retired = true;
      return;
    }
    phase = value;
    try {
      process.kill(-identity.pid, value);
      delivered = true;
    } catch (error) {
      if (isDeniedProcessGroupProbe(error, value)) {
        denied = error;
        signalMembers();
      } else if (extractErrorCode(error) === "ESRCH") {
        retired = true;
      } else {
        throw error;
      }
    }
  };
  const force = () => {
    if (retired || forced) {
      return;
    }
    forced = true;
    signal("SIGKILL");
  };
  const settled = (async () => {
    const graceEndsAt = performance.now() + GRACEFUL_CANCEL_TIMEOUT_MS;
    const deadline = graceEndsAt + 2000;
    try {
      signal(initialSignal);
      forced = initialSignal === "SIGKILL";
      for (;;) {
        if (retired || !isBrokerChildGroupAlive(identity)) {
          break;
        }
        if (performance.now() >= graceEndsAt) {
          force();
        }
        if (denied && !retired) {
          signalMembers();
        }
        if (performance.now() >= deadline) {
          throw new SpawnBrokerError(
            `Spawn broker child cleanup could not be confirmed for pid=${identity.pid}`,
            { cause: signalError ?? denied },
          );
        }
        await delay(50);
      }
    } finally {
      retired = true;
    }
  })();
  return {
    force,
    settled,
    get signaled() {
      return delivered || signaled.size > 0;
    },
  };
}

export function terminateLostBrokerChild(
  pid: number,
  detached: boolean,
  groupIdentity?: BrokerChildGroupIdentity,
) {
  if (detached && groupIdentity) {
    if (groupIdentity.pid !== pid) {
      throw new SpawnBrokerError("Spawn broker cleanup identity changed");
    }
    return terminateRetainedProcessGroup(groupIdentity);
  }
  const termination = killProcessTree(pid, { detached, graceMs: GRACEFUL_CANCEL_TIMEOUT_MS });
  const deadline = performance.now() + GRACEFUL_CANCEL_TIMEOUT_MS + 2000;
  const settled = (async () => {
    for (;;) {
      if (detached) {
        termination?.exited();
        if ((await isPidDefinitelyDeadAsync(pid)) && (await isProcessGroupGoneAsync(pid))) {
          break;
        }
      } else if ((await isPidDefinitelyDeadAsync(pid)) && (termination?.exited() ?? true)) {
        break;
      }
      if (performance.now() >= deadline) {
        throw new SpawnBrokerError(
          `Spawn broker child cleanup could not be confirmed for pid=${pid}`,
        );
      }
      await delay(50);
    }
  })();
  return { force: () => termination?.force(), settled };
}

export async function drainCurrentBrokerProcessGroup(): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const deadline = performance.now() + GRACEFUL_CANCEL_TIMEOUT_MS;
  const signaled = new Map<string, NodeJS.Signals>();
  for (;;) {
    const members = [...readProcessGroupMembers(1000)];
    if (!members.some((member) => member.pid === process.pid && member.pgid === process.pid)) {
      throw new SpawnBrokerError("Spawn broker lost its private process group");
    }
    const signal = performance.now() < deadline ? "SIGTERM" : "SIGKILL";
    if (!signalRevalidatedGroupMembers(process.pid, signal, { snapshot: members, signaled })) {
      return;
    }
    await delay(50);
  }
}

async function isBrokerProcessGroupExtinct(pgid: number): Promise<boolean> {
  if (await isProcessGroupGoneAsync(pgid)) {
    return true;
  }
  if (process.platform !== "linux" || !(await isOwnProcfsAsync())) {
    return false;
  }
  let observedMember = false;
  try {
    for await (const member of readLinuxProcessGroupMembersAsync(1000)) {
      if (member.pgid !== pgid) {
        continue;
      }
      if (!member.state.startsWith("Z") || !(await isPidDefinitelyDeadAsync(member.pid))) {
        return false;
      }
      observedMember = true;
    }
  } catch {
    return false;
  }
  return observedMember;
}

export function terminateBrokerProcessGroup(pgid: number) {
  let retired = false;
  let signalError: unknown;
  let denied: unknown;
  let phase: NodeJS.Signals = "SIGTERM";
  const signaled = new Map<string, NodeJS.Signals>();
  let forceTimer: NodeJS.Timeout | undefined;
  const retire = () => {
    retired = true;
    clearTimeout(forceTimer);
  };
  const signalMembers = async () => {
    try {
      const snapshot: { pid: number; pgid: number }[] = [];
      for await (const member of readLinuxProcessGroupMembersAsync(1000)) {
        snapshot.push(member);
      }
      await signalRevalidatedGroupMembersAsync(pgid, () => (retired ? undefined : phase), {
        snapshot,
        signaled,
      });
    } catch (error) {
      signalError = error;
    }
  };
  const signal = async (value: NodeJS.Signals) => {
    if (retired || isProcessGroupGoneByKernel(pgid)) {
      retire();
      return;
    }
    phase = value;
    try {
      process.kill(-pgid, value);
    } catch (error) {
      if (isDeniedProcessGroupProbe(error, value)) {
        denied = error;
        await signalMembers();
      } else if (extractErrorCode(error) !== "ESRCH") {
        signalError = error;
      }
    }
  };
  const force = () => {
    if (retired) {
      return;
    }
    if (isProcessGroupGone(pgid)) {
      retire();
      return;
    }
    phase = "SIGKILL";
    clearTimeout(forceTimer);
    try {
      process.kill(-pgid, phase); // nosemgrep: security.opengrep.ghsa-jfv4-h8mc-jcp8.immediate-process-tree-sigkill -- Private broker group; synchronous process-exit cleanup cannot await grace.
    } catch (error) {
      if (isDeniedProcessGroupProbe(error, phase)) {
        denied = error;
        try {
          signalRevalidatedGroupMembers(pgid, phase, {
            snapshot: [...readProcessGroupMembers(1000)],
            signaled,
          });
        } catch (memberError) {
          signalError = memberError;
        }
      } else if (extractErrorCode(error) !== "ESRCH") {
        signalError = error;
      }
    }
  };
  let forcing: Promise<void> | undefined;
  const escalate = () => {
    if (retired || forcing) {
      return;
    }
    phase = "SIGKILL";
    forcing = (async () => {
      if (await isProcessGroupGoneAsync(pgid)) {
        retire();
      } else if (!retired) {
        await signal("SIGKILL");
      }
    })().catch((error: unknown) => {
      signalError = error;
    });
  };
  const settled = (async () => {
    try {
      if (await isBrokerProcessGroupExtinct(pgid)) {
        return;
      }
      await signal(phase);
      if (!retired && phase === "SIGTERM") {
        forceTimer = setTimeout(escalate, GRACEFUL_CANCEL_TIMEOUT_MS);
      }
      const deadline = performance.now() + GRACEFUL_CANCEL_TIMEOUT_MS + 2000;
      for (;;) {
        await forcing;
        if (retired || (await isBrokerProcessGroupExtinct(pgid))) {
          break;
        }
        if (performance.now() >= deadline) {
          throw new SpawnBrokerError(
            `Spawn broker group cleanup could not be confirmed for pgid=${pgid}`,
            { cause: signalError ?? denied },
          );
        }
        if (denied) {
          await signalMembers();
        }
        await delay(50);
      }
    } finally {
      retire();
      await forcing;
    }
  })();
  return { force, settled };
}
