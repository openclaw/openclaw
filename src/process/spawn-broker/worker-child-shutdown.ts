import type { ChildProcess } from "node:child_process";
import {
  isBrokerChildGroupAlive,
  terminateLostBrokerChild,
  type BrokerChildGroupIdentity,
} from "./cleanup.js";
import type { BrokerExecaProcess } from "./execa-worker.js";
import type { BrokerResponse } from "./protocol.js";
export type Owned = {
  child: ChildProcess;
  detached: boolean;
  execa?: BrokerExecaProcess;
  output?: Promise<number>;
  announced: boolean;
  events: BrokerResponse[];
  exited: boolean;
  resultSettled: boolean;
  closed: Promise<void>;
  stopping?: Promise<void>;
  groupIdentity?: BrokerChildGroupIdentity;
  groupGone?: boolean;
  openPipes: Set<number>;
};

export function stopChild(entry: Owned): Promise<void> {
  return (entry.stopping ??= (async () => {
    const { child, execa } = entry;
    if (child.connected) {
      child.disconnect();
    }
    // Arm the group join before cancellation lets the leader exit. A retained
    // identity also permits cleanup after the command has already closed.
    const directChildAlive = child.exitCode === null && child.signalCode === null;
    const groupAlive =
      !entry.groupGone &&
      (entry.groupIdentity ? isBrokerChildGroupAlive(entry.groupIdentity) : directChildAlive);
    const termination =
      child.pid && groupAlive
        ? terminateLostBrokerChild(child.pid, entry.detached, entry.groupIdentity)
        : undefined;
    void termination?.settled.catch(() => {});
    if (groupAlive && directChildAlive) {
      execa?.cancel();
    }
    // The host can no longer acknowledge transferred output. Settle both halves
    // of execa's forwarding pipes before joining its native result.
    for (const fd of entry.openPipes) {
      execa?.outputDrained(fd, new Error("Spawn broker is stopping"));
    }
    entry.openPipes.clear();
    for (const stream of execa?.stdio ?? child.stdio ?? []) {
      stream?.destroy();
    }
    await Promise.allSettled([entry.closed, execa?.result, entry.output]);
    await termination?.settled;
    entry.groupGone = true;
  })());
}
