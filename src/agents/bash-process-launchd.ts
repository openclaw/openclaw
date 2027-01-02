import { createHash } from "node:crypto";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isSupported, readProcessIdentity } from "@openclaw/proc-safe/identity";
import { resolveRuntimeScriptEnv } from "../../cli-invocation.mjs";
import { resolveStateDir } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { DURABLE_PROCESS_LAUNCHD_LABEL_PREFIX } from "../daemon/constants.js";
import { hasErrnoCode } from "../infra/errors.js";
import { describeLiveProcesses } from "../process/supervisor/service-child-group-ownership.js";
import type { RunExit, TargetLaunch } from "../process/supervisor/types.js";
import { escapeXml } from "../shared/xml.js";
import {
  runDurableControlCommand,
  type DurableControlOptions,
  type DurableLaunchOptions,
  type DurableProcessObservation,
  type DurableProcessSupervisor,
  type DurableStopOptions as StopOptions,
} from "./bash-process-durable-supervisor.js";
import { DURABLE_LAUNCHD_WRAPPER_SOURCE } from "./bash-process-launchd-wrapper.js";

type WrapperStatus =
  | { phase: "running"; pgid: number; startedAt: number }
  | {
      phase: "exited";
      exitCode: number | null;
      exitSignal: NodeJS.Signals | null;
      reason: "exit" | "signal" | "overall-timeout" | "spawn-error";
      durationMs: number;
      pgid?: number;
      startedAt?: number;
    };

const REQUIREMENT =
  "Durable exec requires Gateway-host execution on Linux with systemd 250 or newer, or on macOS from a logged-in user's GUI (Aqua) session. Use ordinary background exec on unsupported hosts.";
const KILL_GRACE_MS = 10_000;
const failure = () =>
  new Error(
    "Durable process control was not confirmed; inspect process status and `launchctl list` before retrying.",
  );
const LOST_NOTE =
  "\nDurable process supervisor ended before recording the outcome; outcome unknown. Check saved output and side effects before repeating work.\n";
const command = (argv: string[], options: DurableControlOptions = {}): Promise<RunExit> =>
  runDurableControlCommand(argv, options, failure);
const domain = () => `gui/${process.getuid!()}`;
const directory = () => path.join(resolveStateDir(), "processes");
const file = (label: string, suffix: string) => path.join(directory(), `${label}${suffix}`);

function durableProcessUnitName(id: string): string {
  return `${DURABLE_PROCESS_LAUNCHD_LABEL_PREFIX}${createHash("sha256").update(id).digest("hex")}`;
}

function assertLabel(label: string) {
  if (
    !new RegExp(
      `^${DURABLE_PROCESS_LAUNCHD_LABEL_PREFIX.replaceAll(".", "\\.")}[a-f0-9]{64}$`,
    ).test(label)
  ) {
    throw new Error("Invalid durable process job identity.");
  }
}

async function requireDurableProcessHost(): Promise<void> {
  try {
    if (process.platform !== "darwin" || typeof process.getuid !== "function") {
      throw failure();
    }
    const manager = await command(["launchctl", "managername"]);
    if (manager.exitCode !== 0 || manager.stdout.trim() !== "Aqua") {
      throw failure();
    }
  } catch {
    throw new Error(REQUIREMENT);
  }
}

async function readStatus(label: string, signal?: AbortSignal): Promise<WrapperStatus | undefined> {
  let text: string;
  try {
    text = await readFile(file(label, ".status.json"), { encoding: "utf8", signal });
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  // SAFETY: Only the wrapper writes this file, by atomic rename.
  return JSON.parse(text) as WrapperStatus;
}

async function listJob(
  label: string,
  signal?: AbortSignal,
): Promise<{ pid?: number; status: number } | undefined> {
  const reply = await command(["launchctl", "list"], { signal });
  const [header, ...rows] = reply.stdout.split("\n");
  if (reply.exitCode !== 0 || header?.trim().split(/\s+/).join(" ") !== "PID Status Label") {
    throw failure();
  }
  for (const row of rows) {
    const fields = row.split("\t");
    if (fields[2] !== label) {
      continue;
    }
    const pid = fields[0] === "-" ? undefined : Number(fields[0]);
    const status = Number(fields[1]);
    if ((pid !== undefined && !(Number.isInteger(pid) && pid > 0)) || !Number.isInteger(status)) {
      throw failure();
    }
    return { pid, status };
  }
  return undefined;
}

function alive(id: number, startedAt: number): boolean {
  if (Date.now() - os.uptime() * 1000 > startedAt) {
    return false;
  }
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return !hasErrnoCode(error, "ESRCH");
  }
}

function leftovers(pgid: number, startedAt: number, endedAt: number) {
  if (!alive(-pgid, startedAt)) {
    return [];
  }
  return describeLiveProcesses((row) => {
    if (row.pgid !== pgid) {
      return false;
    }
    const identity = isSupported() ? readProcessIdentity(row.pid) : null;
    return (
      !identity ||
      Math.floor((identity.startTimeMicros - 2 * identity.startTimeResolutionMicros) / 1000) <=
        endedAt
    );
  });
}

function exited(status: Extract<WrapperStatus, { phase: "exited" }>): DurableProcessObservation {
  const { pgid, startedAt } = status;
  return {
    state: "exited",
    exitCode: status.exitCode,
    exitSignal: status.exitSignal,
    reason: status.reason,
    result: status.reason,
    durationMs: status.durationMs,
    survivors:
      pgid === undefined || startedAt === undefined
        ? []
        : leftovers(pgid, startedAt, startedAt + status.durationMs),
  };
}

async function readDurableProcess(
  label: string,
  signal?: AbortSignal,
): Promise<DurableProcessObservation> {
  assertLabel(label);
  const before = await readStatus(label);
  if (before?.phase === "exited") {
    return exited(before);
  }
  const job = await listJob(label, signal);
  const status = await readStatus(label);
  if (status?.phase === "exited") {
    return exited(status);
  }
  if (job?.pid) {
    return { state: "running", pid: job.pid };
  }
  if (status?.phase === "running") {
    return before?.phase !== "running" || alive(status.pgid, status.startedAt)
      ? { state: "running" }
      : {
          state: "exited",
          exitCode: null,
          exitSignal: null,
          reason: "spawn-error",
          result: "supervisor-lost",
          note: LOST_NOTE,
          survivors: leftovers(status.pgid, status.startedAt, Date.now()),
        };
  }
  if (!job) {
    return { state: "missing" };
  }
  return job.status === 0
    ? { state: "running" }
    : {
        state: "exited",
        exitCode: null,
        exitSignal: null,
        reason: "spawn-error",
        result: `launchd-status-${job.status}`,
        note: LOST_NOTE,
      };
}

async function confirmTargetLaunch(
  label: string,
  params: DurableLaunchOptions,
): Promise<TargetLaunch> {
  const budget = resolveTimeoutMs("exec.launchd-ack", 1_500);
  const timeout = AbortSignal.timeout(Math.min(budget, params.timeoutMs || budget));
  const signal = params.signal ? AbortSignal.any([timeout, params.signal]) : timeout;
  while (!signal.aborted) {
    const status = await readStatus(label, signal);
    if (status?.phase === "exited" && status.reason === "spawn-error") {
      return "not-started";
    }
    if (
      status &&
      status.pgid !== undefined &&
      Number.isSafeInteger(status.pgid) &&
      status.pgid > 0 &&
      Number.isFinite(status.startedAt) &&
      (status.phase === "running" ||
        (status.phase === "exited" &&
          (status.reason === "exit" ||
            status.reason === "signal" ||
            status.reason === "overall-timeout")))
    ) {
      return "admitted";
    }
    await sleep(25, undefined, { signal });
  }
  return "unconfirmed";
}

async function launchDurableProcess(params: DurableLaunchOptions) {
  const label = durableProcessUnitName(params.id);
  const digest = createHash("sha256").update(DURABLE_LAUNCHD_WRAPPER_SOURCE).digest("hex");
  const wrapperPath = path.join(directory(), `durable-wrapper-${digest.slice(0, 16)}.cjs`);
  await writeFile(wrapperPath, DURABLE_LAUNCHD_WRAPPER_SOURCE, { flag: "wx", mode: 0o600 }).catch(
    (error: unknown) => {
      if (!hasErrnoCode(error, "EEXIST")) {
        throw error;
      }
    },
  );
  const specPath = file(label, ".spec.json");
  const wrapperEnv = resolveRuntimeScriptEnv({});
  const env = { ...params.env };
  if (wrapperEnv.BUN_BE_BUN) {
    delete env.BUN_BE_BUN;
  }
  const spec = {
    argv: params.argv,
    cwd: params.cwd,
    env,
    logPath: params.logPath,
    statusPath: file(label, ".status.json"),
    timeoutMs: params.timeoutMs ?? 0,
    killGraceMs: KILL_GRACE_MS,
  };
  await writeFile(specPath, JSON.stringify(spec), { flag: "wx", mode: 0o600 });
  const strings = (values: string[]) =>
    values.map((value) => `<string>${escapeXml(value)}</string>`).join("");
  const environment = wrapperEnv.BUN_BE_BUN
    ? `<key>EnvironmentVariables</key><dict><key>BUN_BE_BUN</key>${strings([wrapperEnv.BUN_BE_BUN])}</dict>\n`
    : "";
  const plistPath = file(label, ".plist");
  await writeFile(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${strings([process.execPath, wrapperPath, specPath])}</array>
${environment}<key>WorkingDirectory</key>${strings([directory()])}
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>ProcessType</key><string>Interactive</string>
<key>ExitTimeOut</key><integer>${KILL_GRACE_MS / 1000 + 5}</integer>
<key>SoftResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
<key>HardResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
<key>StandardOutPath</key>${strings([params.logPath])}
<key>StandardErrorPath</key>${strings([params.logPath])}
</dict></plist>
`,
    { flag: "wx" },
  );
  await chmod(plistPath, 0o644);
  const result = await command(["launchctl", "bootstrap", domain(), plistPath], {
    assertCurrent: params.assertCurrent,
    initiateSpawn: params.initiateSpawn,
  });
  if (result.exitCode !== 0) {
    throw failure();
  }
  const targetLaunch: TargetLaunch = params.confirmTarget
    ? await confirmTargetLaunch(label, params).catch(() => "unconfirmed" as const)
    : "unconfirmed";
  return { unitName: label, targetLaunch };
}

async function stopDurableProcess(label: string, options: StopOptions = {}): Promise<void> {
  assertLabel(label);
  const deadline = Date.now() + KILL_GRACE_MS + 5_000;
  let signalled = false;
  let observed = await readDurableProcess(label);
  while (observed.state === "running") {
    if (observed.pid && !signalled) {
      const reply = await command(
        ["launchctl", "kill", "SIGTERM", `${domain()}/${label}`],
        options,
      );
      signalled = reply.exitCode === 0;
    }
    if (Date.now() > deadline) {
      throw failure();
    }
    await sleep(250);
    observed = await readDurableProcess(label);
  }
}

async function cleanupDurableProcess(label: string, options?: StopOptions): Promise<boolean> {
  assertLabel(label);
  const reply = await command(["launchctl", "bootout", `${domain()}/${label}`], options);
  if (reply.exitCode !== 0 && (await listJob(label))) {
    throw failure();
  }
  for (const suffix of [".plist", ".spec.json", ".status.json", ".status.json.tmp"]) {
    await rm(file(label, suffix), { force: true });
  }
  return true;
}

export const launchdDurableSupervisor: DurableProcessSupervisor = {
  unitName: durableProcessUnitName,
  requireHost: requireDurableProcessHost,
  launch: launchDurableProcess,
  read: readDurableProcess,
  stop: stopDurableProcess,
  cleanup: cleanupDurableProcess,
};
