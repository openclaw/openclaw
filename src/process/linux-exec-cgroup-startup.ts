import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveExecIoDevices } from "./linux-exec-cgroup-device.js";
import {
  hasAgentExecCgroupPolicy,
  prepareAgentExecCgroupScope,
  reloadGatewayExecCgroup,
  resolveGatewayServiceCgroup,
} from "./linux-exec-cgroup.js";

const cgroupMount = "/sys/fs/cgroup";
const budgetKeys = ["rbps", "wbps", "riops", "wiops"] as const;
type IoBudget = Record<(typeof budgetKeys)[number], number>;

function readOptional(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return "";
    }
    throw error;
  }
}

function ioBudget(root: string, device: string, budget: IoBudget): IoBudget {
  for (let ancestor = root; ancestor !== cgroupMount; ancestor = path.dirname(ancestor)) {
    const line = readOptional(path.join(ancestor, "io.max"))
      .split("\n")
      .find((entry) => entry.startsWith(`${device} `));
    for (const field of line?.split(/\s+/u).slice(1) ?? []) {
      const [key, value] = field.split("=");
      for (const dimension of budgetKeys) {
        if (key === dimension && value !== "max" && Number(value) > 0) {
          budget[dimension] = Math.min(
            budget[dimension],
            Math.max(1, Math.floor(Number(value) / 2)),
          );
        }
      }
    }
  }
  return budget;
}

function resolveIoLimits(stateDir: string, root: string): string[] {
  const constrained = process.constrainedMemory();
  const physical = constrained > 0 ? Math.min(os.totalmem(), constrained) : os.totalmem();
  const ioSizingBytes = Math.max(
    1,
    Math.floor(Math.min(physical / 4, (physical - process.memoryUsage.rss()) / 2)),
  );
  const devices = resolveExecIoDevices(stateDir);
  return devices.map((device) => {
    const nonRotational = readOptional(`/sys/dev/block/${device}/queue/rotational`) === "0";
    const bytesPerSecond = nonRotational
      ? 250 * 1024 ** 2
      : Math.max(1, Math.floor(ioSizingBytes / 600 / devices.length));
    const budget = ioBudget(root, device, {
      rbps: bytesPerSecond,
      wbps: bytesPerSecond,
      riops: nonRotational ? 40_960 : Math.max(1, Math.floor(bytesPerSecond / 4096)),
      wiops: nonRotational ? 40_960 : Math.max(1, Math.floor(bytesPerSecond / 4096)),
    });
    return `${device} ${budgetKeys.map((key) => `${key}=${budget[key]}`).join(" ")}`;
  });
}

function missingIoDirections(existing: string[], limits: string[]): string {
  const rows = limits.length
    ? limits.map((limit) => {
        const device = limit.split(" ", 1)[0];
        return existing.find((line) => line.startsWith(`${device} `)) ?? "";
      })
    : existing;
  const missing = [];
  if (rows.some((row) => !/\sr(?:bps|iops)=[1-9]\d*(?:\s|$)/u.test(row))) {
    missing.push("reads");
  }
  if (rows.some((row) => !/\sw(?:bps|iops)=[1-9]\d*(?:\s|$)/u.test(row))) {
    missing.push("writes");
  }
  return missing.join(" or ");
}

function initializeDelegatedExecCgroup(
  root: string,
  controllers: readonly string[],
  limits: string[],
  ioFailure: string,
  retainingCpu: boolean,
): string {
  const leaf = path.join(root, "agent-exec");
  const skippedIo = (reason: string) => `IO ceiling skipped: ${reason}.`;
  if (readOptional(path.join(leaf, "cgroup.procs"))) {
    const retained =
      "Existing commands retain their shared exec cgroup policy; memory protection uses the shared sampler.";
    if (!retainingCpu) {
      const warning =
        "New commands will run outside the retained exec cgroup without its IO limits. Check CPU delegation and cpu.weight=10.";
      process.emitWarning(`Agent exec: ${warning}`);
      return `${retained} ${warning}`;
    }
    let reason = ioFailure;
    if (limits.length > 0) {
      const rows = readOptional(path.join(leaf, "io.max")).split("\n");
      const missing = missingIoDirections(rows, limits);
      if (!missing) {
        return retained;
      }
      reason = `the Gateway exec cgroup has no IO limit for ${missing} on at least one state device`;
    }
    const warning = skippedIo(reason);
    process.emitWarning(`Agent exec ${warning}`);
    return `${retained} ${warning}`;
  }
  const subtree = controllers.map((controller) => `+${controller}`).join(" ");
  fs.writeFileSync(path.join(root, "cgroup.subtree_control"), subtree);
  fs.mkdirSync(leaf, { recursive: true });
  if (controllers.includes("memory")) {
    fs.writeFileSync(path.join(leaf, "memory.high"), "max");
  }
  // Keep a verified CPU policy in force while refreshing optional controllers.
  if (!retainingCpu) {
    fs.writeFileSync(path.join(leaf, "cpu.weight"), "100");
  }
  for (const line of limits) {
    fs.writeFileSync(path.join(leaf, "io.max"), line);
  }
  fs.writeFileSync(path.join(leaf, "cgroup.subtree_control"), subtree);
  prepareAgentExecCgroupScope(leaf);
  if (!retainingCpu) {
    fs.writeFileSync(path.join(leaf, "cpu.weight"), "10");
  }
  if (!limits.length) {
    const warning = skippedIo(ioFailure);
    process.emitWarning(`Agent exec ${warning} CPU weight and memory protection remain active.`);
    return `Agent exec isolation active: cpu.weight=10. ${warning} Memory protection uses the shared sampler.`;
  }
  return `Agent exec IO isolation active: cpu.weight=10; io.max: ${limits.join("; ")}. Each session shares half the aggregate IO ceiling. Memory protection uses the shared sampler.`;
}

export async function initializeGatewayExecCgroup(stateDir: string): Promise<string> {
  if (process.platform !== "linux") {
    return "Agent exec cgroup isolation is only available on Linux.";
  }
  reloadGatewayExecCgroup();
  let throttleFailure = "";
  let retainingCpu = false;
  try {
    const relative = /^0::(.+)$/mu.exec(fs.readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    const service = relative && /^(.*\.service)(?:\/.*)?$/u.exec(relative)?.[1];
    const legacy = service && path.join(cgroupMount, service, "agent-exec");
    let existingIo = "";
    const inAgentExec =
      relative === `${service}/agent-exec` || relative?.startsWith(`${service}/agent-exec/`);
    if (legacy && !inAgentExec) {
      existingIo = readOptional(path.join(legacy, "io.max"));
      try {
        const high = Number(readOptional(path.join(legacy, "memory.high")));
        if (high > 0 && Number.isFinite(high)) {
          fs.writeFileSync(path.join(legacy, "memory.high"), "max");
        }
      } catch (error) {
        throttleFailure = ` The earlier memory.high throttle could not be removed: ${String(error)}.`;
      }
    }
    const delegation = resolveGatewayServiceCgroup();
    if (!delegation || path.basename(relative ?? "") !== "gateway") {
      throw new Error("requires Delegate=yes and DelegateSubgroup=gateway (systemd 254+)");
    }
    const { root, controllers } = delegation;
    const leaf = path.join(root, "agent-exec");
    try {
      fs.accessSync(leaf, fs.constants.W_OK | fs.constants.X_OK);
      fs.accessSync(path.join(leaf, "cgroup.procs"), fs.constants.W_OK);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
    const retainedRows = existingIo
      .split("\n")
      .filter((line) => /(?:rbps|wbps|riops|wiops)=[1-9]\d*/u.test(line));
    let limits: string[] = [];
    let ioFailure = "the state-device IO budget is unavailable";
    if (controllers.includes("io")) {
      try {
        limits = resolveIoLimits(stateDir, root);
      } catch (error) {
        ioFailure = String(error);
      }
    } else {
      ioFailure = "IO controller unavailable";
    }
    const keepPolicy = throttleFailure !== "" || (retainedRows.length > 0 && !limits.length);
    retainingCpu = hasAgentExecCgroupPolicy();
    if (keepPolicy && retainingCpu) {
      if (!retainedRows.length) {
        const reason = limits.length ? "the earlier memory throttle could not be reset" : ioFailure;
        const warning = `IO ceiling skipped: ${reason}.`;
        process.emitWarning(`Agent exec ${warning}${throttleFailure}`);
        return `Agent exec isolation active: retaining cpu.weight=10. ${warning} Memory protection uses the shared sampler.${throttleFailure}`;
      }
      const coverage = limits.length
        ? ""
        : ` The Gateway cannot verify IO coverage for the current state directory (${ioFailure}).`;
      const missing = missingIoDirections(retainedRows, limits);
      const warning =
        coverage +
        (missing
          ? ` The Gateway exec cgroup has no IO limit for ${missing} on at least one ${limits.length ? "state" : "retained"} device.`
          : "");
      if (warning) {
        process.emitWarning(`Agent exec:${warning}`);
      }
      return `Agent exec isolation active: retaining existing aggregate IO limits. Memory protection uses the shared sampler.${warning}${throttleFailure}`;
    }
    // The IO ceiling depends on a state block device; CPU weight and memory.high do not.
    return `${initializeDelegatedExecCgroup(root, controllers, limits, ioFailure, retainingCpu)}${throttleFailure}`;
  } catch (error) {
    if (retainingCpu && hasAgentExecCgroupPolicy()) {
      const warning = `Could not refresh the exec cgroup: ${String(error)}. Check IO limits and controller delegation.`;
      process.emitWarning(`Agent exec: ${warning}`);
      return `Agent exec isolation active: retaining cpu.weight=10. ${warning} Memory protection uses the shared sampler.${throttleFailure}`;
    }
    return `Agent exec isolation unavailable: ${String(error)}. Continuing with shared sampled memory protection. Check Gateway service delegation with openclaw doctor.${throttleFailure}`;
  }
}
