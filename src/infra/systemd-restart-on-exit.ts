import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseKeyValueOutput } from "../daemon/runtime-parse.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { parseSystemdTimeSpanMs } from "../daemon/systemd-time-span.js";
import {
  hasSystemdUnitDependents,
  hasSystemdUnitExitActions,
} from "../daemon/systemd-unit-dependents.js";
import { parseSystemdCgroupUnit } from "./systemd-stop-timeout.js";

const SYSTEMCTL_TIMEOUT_MS = 500;
const GENERATED_RESTART_DELAY_MS = 5_000;
const SIGTERM_NUMBER = "15";
const UNIT_PROPERTIES = [
  "MainPID",
  "Restart",
  "RestartUSec",
  "RestartPreventExitStatus",
  "RestartSteps",
  "RestartMode",
  "KillMode",
  "KillSignal",
  "RestartKillSignal",
  "SendSIGHUP",
  "RemainAfterExit",
  "ExitType",
  "ExecStop",
  "ExecStopPost",
  "BoundBy",
  "ConsistsOf",
  "RequiredBy",
  "RequisiteOf",
  "PropagatesStopTo",
  "DropInPaths",
  "Requires",
  "Wants",
  "Requisite",
  "BindsTo",
  "Upholds",
  "OnSuccess",
  "OnFailure",
  "SuccessAction",
  "FailureAction",
  "StartLimitBurst",
  "StartLimitIntervalUSec",
  "JobTimeoutUSec",
  "JobRunningTimeoutUSec",
].join(",");

function systemctlUser(args: string[]) {
  return spawnSync("systemctl", ["--user", "--no-ask-password", ...args], {
    encoding: "utf8",
    env: resolveServiceManagerEnv(),
    timeout: SYSTEMCTL_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
}

function canStartWithoutRateLimit(unit: Record<string, string>): boolean {
  const intervalMs = parseSystemdTimeSpanMs(unit.startlimitintervalusec ?? "");
  return (
    unit.startlimitburst === "0" ||
    (intervalMs !== undefined && process.uptime() * 1_000 >= intervalMs)
  );
}

function hasOnlyGeneratedDependencies(unit: Record<string, string>): boolean {
  const listed = (value: string | undefined) => value?.split(/\s+/u).filter(Boolean) ?? [];
  return (
    unit.dropinpaths === "" &&
    !unit.requisite &&
    !unit.bindsto &&
    !unit.upholds &&
    listed(unit.requires).every((name) => /^basic\.target$|\.(?:slice|mount)$/u.test(name)) &&
    listed(unit.wants).every((name) => name === "network-online.target")
  );
}

function restartOwnSystemdUserUnit(): void {
  const { cgroupUnit, scope } = parseSystemdCgroupUnit(readFileSync("/proc/self/cgroup", "utf8"));
  if (!cgroupUnit || scope !== "user") {
    return;
  }
  const show = systemctlUser(["show", `--property=${UNIT_PROPERTIES}`, "--", cgroupUnit]);
  if (show.status !== 0) {
    return;
  }
  const unit = parseKeyValueOutput(show.stdout, "=");
  if (
    unit.mainpid !== String(process.pid) ||
    unit.restart !== "always" ||
    parseSystemdTimeSpanMs(unit.restartusec ?? "") !== GENERATED_RESTART_DELAY_MS ||
    unit.restartpreventexitstatus?.split(/\s+/u).includes("0") ||
    (unit.restartsteps ?? "0") !== "0" ||
    (unit.restartmode ?? "normal") !== "normal" ||
    unit.killmode !== "mixed" ||
    unit.killsignal !== SIGTERM_NUMBER ||
    unit.restartkillsignal !== SIGTERM_NUMBER ||
    unit.sendsighup !== "no" ||
    unit.remainafterexit !== "no" ||
    (unit.exittype ?? "main") !== "main" ||
    Boolean(unit.execstop) ||
    Boolean(unit.execstoppost) ||
    hasSystemdUnitDependents(unit) ||
    hasSystemdUnitExitActions(unit) ||
    !hasOnlyGeneratedDependencies(unit) ||
    // A queued restart job can expire while cgroup cleanup is still stopping the unit.
    unit.jobtimeoutusec !== "infinity" ||
    unit.jobrunningtimeoutusec !== "infinity" ||
    !canStartWithoutRateLimit(unit)
  ) {
    return;
  }
  systemctlUser(["--no-block", "--job-mode=fail", "try-restart", "--", cgroupUnit]);
}

export function restartSystemdUserUnitOnCleanExit(): void {
  process.once("exit", (code) => {
    if (code !== 0) {
      return;
    }
    process.on("SIGTERM", () => {});
    try {
      restartOwnSystemdUserUnit();
    } catch {}
  });
}
