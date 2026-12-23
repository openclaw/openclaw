import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
} from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { expectDefined } from "@openclaw/normalization-core";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { assertAppContainerSpawnSupported } from "../infra/windows-appcontainer-spawn.js";
import { readLinuxProcessStat } from "../shared/pid-alive.js";
import { getAgentExecCgroup, type ProcessExecutionIntent } from "./linux-exec-cgroup.js";
import type { OomSpawnOptions } from "./linux-oom-score-spawn.js";
import { prepareOomScoreAdjustedSpawn } from "./linux-oom-score.js";
import { runWithSpawnBrokerAdmission } from "./spawn-broker/admission.js";
import { getSpawnBroker, runWithSpawnBroker } from "./spawn-broker/context.js";
import { brokerSpawnOptions, supportsSpawnBrokerCommandTransport } from "./spawn-broker/pipe.js";
import { recordChildProcessSpawn } from "./spawn-diagnostics.js";
import type { SpawnInitiation } from "./spawn-initiation.js";

export type StdioBrokerGeneration = { pid: number; startTicks: number };
type BrokeredStdioProcess = ChildProcess &
  Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr"> & {
    brokerGeneration: StdioBrokerGeneration;
    waitForCleanup: () => Promise<void>;
  };

export async function trySpawnDetachedBrokerStdio(
  command: string,
  args: string[],
  options: Pick<SpawnOptions, "cwd" | "env">,
  assertCurrent?: () => void | Promise<void>,
): Promise<BrokeredStdioProcess | undefined> {
  const broker =
    process.platform === "linux" && supportsSpawnBrokerCommandTransport()
      ? getSpawnBroker()
      : undefined;
  if (!broker) {
    return undefined;
  }
  if (
    !(await broker.ready().then(
      () => true,
      () => false,
    ))
  ) {
    return undefined;
  }
  const pid = broker.pid;
  const parent = pid === undefined ? null : readLinuxProcessStat(pid);
  if (pid === undefined || parent?.parentPid !== process.pid) {
    throw new Error("Detached stdio launcher identity is unavailable");
  }
  let launchRefusal: { error: unknown } | undefined;
  const initiateSpawn = assertCurrent
    ? AsyncLocalStorage.bind(async (launch: () => void) => {
        try {
          await assertCurrent();
        } catch (error) {
          launchRefusal = { error };
          throw error;
        }
        launch();
      })
    : undefined;
  const child = broker.spawn(
    command,
    args,
    {
      ...options,
      cwd: options.cwd ?? process.cwd(),
      detached: true,
      sandboxTransport: true,
      stdio: "pipe",
    },
    initiateSpawn,
  );
  recordChildProcessSpawn(command, child, undefined, args, "broker");
  const waitForCleanup = async () => {
    await child.waitForClose();
    if (!child.notStarted && !(await child.waitForNativeClose())) {
      await broker.waitForCleanup();
    }
  };
  try {
    await child.ready();
    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr) {
      throw new Error("Detached stdio launcher did not hand off all pipes");
    }
    return Object.assign(child, {
      stdin,
      stdout,
      stderr,
      brokerGeneration: { pid, startTicks: parent.startedAt },
      waitForCleanup,
    });
  } catch (error) {
    child.kill("SIGKILL");
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    await waitForCleanup();
    throw launchRefusal ? launchRefusal.error : error;
  }
}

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
  const mode = getSpawnBroker()?.retainedSpawnMode;
  if (mode === "native") {
    return runWithSpawnBroker(undefined, () => spawnProcess(command, args, options));
  }
  if (mode === "refuse" && !brokerSpawnOptions(options)) {
    throw new Error("Spawn broker is unavailable");
  }
  return runWithSpawnBrokerAdmission("retained", () => spawnProcess(command, args, options));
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
