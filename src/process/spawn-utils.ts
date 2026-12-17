import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { expectDefined } from "@openclaw/normalization-core";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { assertAppContainerSpawnSupported } from "../infra/windows-appcontainer-spawn.js";
import { getAgentExecCgroup, type ProcessExecutionIntent } from "./linux-exec-cgroup.js";
import type { OomSpawnOptions } from "./linux-oom-score-spawn.js";
import { prepareOomScoreAdjustedSpawn } from "./linux-oom-score.js";
import { runWithSpawnBrokerAdmission } from "./spawn-broker/admission.js";
import { getSpawnBroker } from "./spawn-broker/context.js";
import { brokerSpawnOptions } from "./spawn-broker/pipe.js";
import { recordChildProcessSpawn } from "./spawn-diagnostics.js";
import type { SpawnInitiation } from "./spawn-initiation.js";

export function spawnProcess(
  command: string,
  args: string[],
  options: OomSpawnOptions,
  initiateSpawn?: SpawnInitiation,
  executionIntent: ProcessExecutionIntent = "gateway-internal",
  executionScopeKey?: string,
): ChildProcess {
  assertAppContainerSpawnSupported(options.stdio);
  const broker = getSpawnBroker();
  const brokerable = broker && brokerSpawnOptions(options);
  const child =
    broker && brokerable
      ? broker.spawn(
          command,
          args,
          options,
          initiateSpawn,
          executionIntent === "agent-tool" ? getAgentExecCgroup(executionScopeKey) : undefined,
        )
      : initiateSpawn
        ? initiateSpawn(() =>
            runWithMainThreadTask("process:spawn", () => spawn(command, args, options), "native"),
          )
        : runWithMainThreadTask("process:spawn", () => spawn(command, args, options), "native");
  if (!options.shell && options.argv0 !== undefined) {
    prepareOomScoreAdjustedSpawn(command, args, options).afterSpawn?.(child.pid);
  }
  recordChildProcessSpawn(
    command,
    child,
    undefined,
    args,
    brokerable ? "broker" : broker ? "native.stdio" : "native.no-broker",
  );
  return child;
}

export function spawnRetainedProcess(
  command: string,
  args: string[],
  options: OomSpawnOptions,
): ChildProcess {
  return runWithSpawnBrokerAdmission("mcp", () => spawnProcess(command, args, options));
}

export function spawnPlacedAgentShell(
  command: string,
  args: string[],
  options: SpawnOptions,
  initiateSpawn?: SpawnInitiation,
): ChildProcess {
  const broker = getSpawnBroker();
  const agentExecCgroup = broker && brokerSpawnOptions(options) ? undefined : getAgentExecCgroup();
  if (!agentExecCgroup || options.shell === true || options.argv0 !== undefined) {
    return spawnProcess(command, args, options, initiateSpawn, "agent-tool");
  }
  const cgroupProcs = `${agentExecCgroup}/cgroup.procs`.replace(/'/g, `'\\''`);
  const launcher = [
    `printf '%s\\n' "$$" >> '${cgroupProcs}' 2>/dev/null || true`,
    'exec "$@"',
  ].join("; ");
  return spawnProcess(
    "/bin/sh",
    ["-c", launcher, "openclaw-agent-exec", command, ...args],
    options,
    initiateSpawn,
    "agent-tool",
  );
}

export async function spawnAndWait(params: {
  assertCurrent?: () => void;
  initiateSpawn?: SpawnInitiation;
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  argv: string[];
  options: OomSpawnOptions;
  spawnImpl?: typeof spawnProcess;
}): Promise<ChildProcess> {
  assertAppContainerSpawnSupported(params.spawnImpl ? undefined : params.options.stdio);
  const spawnImpl = params.spawnImpl ?? spawnProcess;
  params.assertCurrent?.();
  const child = spawnImpl(
    expectDefined(params.argv[0], "argv entry at 0"),
    params.argv.slice(1),
    params.options,
    params.initiateSpawn,
    params.executionIntent,
    params.executionScopeKey,
  );
  await once(child, "spawn");
  return child;
}
