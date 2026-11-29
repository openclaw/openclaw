import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { satisfies } from "semver";
import { execFileUtf8 } from "../../daemon/exec-file.js";
import { isBunRuntime, isNodeRuntime } from "../../daemon/runtime-binary.js";
import type { SystemdServiceAccountMismatch } from "../../daemon/service-inspection-error.js";
import { execSystemctl } from "../../daemon/systemd-exec.js";
import {
  findRootOwnedRunuser,
  serviceAccountArgv,
} from "../../daemon/systemd-service-account-command.js";
import { readSystemdServiceExecStartAsRoot } from "../../daemon/systemd-service-files.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isSupportedBunVersion } from "../../infra/runtime-guard.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { readLinuxProcessStat } from "../../shared/pid-alive.js";

// Bridge for published updaters (2026.9.7 through 2026.12.1-beta.1) that call `update admit`
// on a root-owned package whose system unit runs as another account. The old Gateway's
// stale-install observer restarts the unit onto the new package while the updater still holds
// its package rollback, and it cannot see root's lease. So the unit is held down until the
// updater exits. Delete this module when the oldest supported first hop contains #207304.
const DROP_IN = "zz-openclaw-update-hold.conf";
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const SAFE_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const UNIT_NAME = /^[A-Za-z0-9_.@:-]+\.service$/u;
// systemd expands "$" and "%" in transient command lines and properties.
const SAFE_ARGUMENT = /^[A-Za-z0-9_./@:+-]+$/u;
const RESTART_SETTLE_SECONDS = 120;

const holdUnit = (runId: string) => `openclaw-update-hold-${runId}.service`;

// Runs in the transient unit, outside the package the updater replaces or rolls back.
// Its source uses neither "$" nor "%" for the same expansion reason.
const WAITER = `const fs = require("node:fs"), cp = require("node:child_process"), crypto = require("node:crypto");
const [unit, pid, start, dropIn, buildInfo, build, settle] = process.argv.slice(1);
const ctl = (...args) => cp.spawnSync("systemctl", args, { encoding: "utf8" });
const alive = () => { try { return fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").pop().split(" ")[19] === start; } catch { return false; } };
const digest = () => { try { return crypto.createHash("sha256").update(fs.readFileSync(buildInfo)).digest("hex"); } catch { return ""; } };
if (!alive()) { console.log("Updater " + pid + " already exited; " + unit + " not held."); process.exit(1); }
fs.mkdirSync(dropIn.slice(0, dropIn.lastIndexOf("/")), { recursive: true });
fs.writeFileSync(dropIn, "[Service]\\nRestart=no\\nRestartForceExitStatus=\\n");
ctl("daemon-reload");
console.log("Holding " + unit + " while updater " + pid + " runs.");
process.on("SIGTERM", () => process.exit(0));
let ticks = 0, stopped = false;
const timer = setInterval(() => {
  if (alive()) {
    // The old Gateway must not keep serving the replaced package while the updater verifies it.
    if (!stopped && digest() !== build) { stopped = true; const r = ctl("stop", unit); console.log("Package replaced; stopping " + unit + " until the updater exits: " + (r.status === 0 ? "stopped" : "stop failed " + r.stderr.trim())); }
    if (++ticks === 600) { ticks = 0; console.log("Updater " + pid + " still running; " + unit + " stays held."); }
    return;
  }
  clearInterval(timer);
  fs.rmSync(dropIn, { force: true });
  ctl("daemon-reload");
  const active = ctl("is-active", "--quiet", unit).status === 0;
  if (active && digest() === build) { console.log("Package unchanged and " + unit + " active; not restarted."); return; }
  // A stopped unit is started: units that refuse manual stops also refuse restart jobs.
  const r = ctl(active ? "restart" : "start", unit);
  console.log("Updater exited; " + (active ? "restart " : "start ") + unit + (r.status === 0 ? "" : " failed: " + r.stderr.trim()) + "; checking it again in " + settle + " s.");
  // Nobody watches the command any more; "<3>" logs a unit that did not come up at error priority.
  setTimeout(() => { const state = ctl("is-active", unit).stdout.trim(); console.log(state === "active" ? unit + " is active " + settle + " s after the update." : "<3>" + unit + " is " + state + ", not active, " + settle + " s after the update. Check: journalctl -u " + unit); }, Number(settle) * 1000);
}, 1000);`;

type HoldResult = { held: true; message: string } | { held: false; reason: string };

async function isInside(child: string, parents: string[]): Promise<boolean> {
  const real = async (value: string) => await fs.realpath(value).catch(() => path.resolve(value));
  const resolved = await real(child);
  for (const parent of parents) {
    const base = await real(parent);
    if (base !== "/" && (resolved === base || resolved.startsWith(`${base}/`))) {
      return true;
    }
  }
  return false;
}

/** Schedule the waiter, let it install the hold, and confirm systemd applies it. */
export async function holdServiceRestartForShippedUpdater(params: {
  unit: SystemdServiceAccountMismatch;
  root: string;
  runId: string;
  supervisorPid: number;
  noRestart: boolean;
  nodeEngine: string | undefined;
}): Promise<HoldResult> {
  const refuse = (reason: string): HoldResult => ({ held: false, reason });
  const { unitName, serviceUser } = params.unit;
  const updater = process.ppid;
  const started = readLinuxProcessStat(updater)?.startedAt;
  const dropIn = `/run/systemd/system/${unitName}.d/${DROP_IN}`;
  const buildInfo = path.join(params.root, "dist", "build-info.json");
  if (process.geteuid?.() !== 0 || !serviceUser || ["root", "0"].includes(serviceUser)) {
    return refuse("the restart hold needs root and a unit User= other than root");
  }
  if (
    !RUN_ID.test(params.runId) ||
    !UNIT_NAME.test(unitName) ||
    ![buildInfo, process.execPath].every((value) => SAFE_ARGUMENT.test(value)) ||
    params.supervisorPid !== updater ||
    !started
  ) {
    return refuse("the installed updater's process, run or paths could not be identified");
  }
  let environment: Record<string, string | undefined>;
  let executable: string | undefined;
  try {
    const command = await readSystemdServiceExecStartAsRoot(
      { OPENCLAW_SYSTEMD_UNIT: unitName },
      { scope: "system", unitName, unitPath: params.unit.unitPath },
      serviceUser,
    );
    environment = command?.environment ?? {};
    executable = command?.programArguments[0];
  } catch (cause) {
    return refuse(
      `${unitName} or its EnvironmentFile= could not be read (${formatErrorMessage(cause)})`,
    );
  }
  const entry = await execFileUtf8("/usr/bin/getent", ["passwd", serviceUser], { timeout: 1_000 });
  const fields = entry.stdout.trim().split(":");
  if (entry.code !== 0 || fields.length !== 7 || ![fields[0], fields[2]].includes(serviceUser)) {
    return refuse(`the unit's User= (${serviceUser}) does not resolve to an account`);
  }
  const account = fields[0] ?? "";
  const home = fields[5];
  const serviceState = [
    environment.OPENCLAW_STATE_DIR,
    environment.OPENCLAW_CONFIG_PATH && path.dirname(environment.OPENCLAW_CONFIG_PATH),
    home,
  ].filter((value): value is string => Boolean(value));
  for (const selector of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"] as const) {
    const value = process.env[selector]?.trim();
    if (value && (await isInside(value, serviceState))) {
      return refuse(
        `${selector} selects the service's state, which this updater has already written as root`,
      );
    }
  }
  const runuser = await findRootOwnedRunuser();
  if (!runuser) {
    return refuse("no root-owned runuser was found");
  }
  // State-free: the account runs only its runtime's --version, without the unit's environment.
  const bun = isBunRuntime(executable ?? "");
  const probe =
    executable && path.isAbsolute(executable) && (bun || isNodeRuntime(executable))
      ? await runCommandWithTimeout(
          serviceAccountArgv({ runuser, account, argv: [executable, "--version"] }),
          {
            baseEnv: {},
            env: { PATH: SAFE_PATH },
            cwd: "/",
            timeoutMs: 10_000,
            killProcessTree: true,
          },
        ).catch(() => undefined)
      : undefined;
  const version = probe?.code === 0 ? probe.stdout.trim() : "";
  const engine = params.nodeEngine ?? "*";
  if (
    !version ||
    (bun
      ? !isSupportedBunVersion(version)
      : !satisfies(version, engine, { includePrerelease: true }))
  ) {
    return refuse(
      `the service runtime ${/^v?[\w.+-]{1,40}$/u.test(version) ? version : JSON.stringify(executable)} cannot run this package as ${account}`,
    );
  }
  const build = await fs
    .readFile(buildInfo)
    .then((bytes) => createHash("sha256").update(bytes).digest("hex"))
    .catch(() => "none");
  const hold = holdUnit(params.runId);
  // A repeated admission of the same run reuses its hold; only the scheduler cleans one up.
  const scheduledHere = !(await isServiceRestartHeld(params.runId));
  const scheduled = !scheduledHere
    ? { code: 0, stderr: "" }
    : await execFileUtf8(
        "systemd-run",
        [
          `--unit=${hold}`,
          `--setenv=HELD_UNIT=${unitName}`,
          "--collect",
          "--quiet",
          `--description=Hold ${unitName} until OpenClaw update ${params.runId} exits`,
          `--property=ExecStopPost=rm -f ${dropIn}`,
          `--property=ExecStopPost=-rmdir ${path.dirname(dropIn)}`,
          "--property=ExecStopPost=systemctl daemon-reload",
          process.execPath,
          "-e",
          WAITER,
          unitName,
          String(updater),
          String(started),
          dropIn,
          buildInfo,
          build,
          String(RESTART_SETTLE_SECONDS),
        ],
        { timeout: 10_000 },
      );
  let restart = "";
  let forced = "";
  // A timed-out systemd-run can still have started the waiter, so a failure cleans up below too.
  for (let attempt = 0; scheduled.code === 0 && attempt < 50; attempt += 1) {
    const shown = await execSystemctl(
      ["show", unitName, "-p", "Restart", "-p", "RestartForceExitStatus", "-p", "DropInPaths"],
      undefined,
      5_000,
    );
    const properties = Object.fromEntries(
      shown.stdout
        .trim()
        .split("\n")
        .map((line) => line.split("=", 2)),
    );
    restart = properties.Restart ?? "";
    forced = properties.RestartForceExitStatus ?? "";
    if (properties.DropInPaths?.split(" ").includes(dropIn)) {
      // Forced exit statuses restart a unit even under Restart=no.
      if (restart === "no" && !forced) {
        const after = params.noRestart
          ? `then starts it: no installed updater can keep the old Gateway serving after the package is replaced, so --no-restart cannot leave it running`
          : "then restarts it";
        return {
          held: true,
          message: `${unitName} runs as ${account}: this update replaces only the package. ${unitName} stops when the package is replaced and stays stopped until this command exits, ${after} on the installed package; its boot as ${account} migrates the service's state. This command does not verify that restart; ${RESTART_SETTLE_SECONDS} s later, journalctl -u ${hold} records whether ${unitName} is active. Check it with: systemctl status ${unitName}; journalctl -u ${unitName}. Lines from this updater about restarting the service, openclaw update repair or root's own state do not apply to ${unitName}.`,
        };
      }
      break;
    }
    if ((await execSystemctl(["is-active", "--quiet", hold], undefined, 5_000)).code !== 0) {
      break;
    }
    await delay(200);
  }
  if (scheduledHere) {
    // The waiter's ExecStopPost removes the drop-in; remove it here too if the stop fails.
    await execSystemctl(["stop", hold], undefined, 10_000);
    await fs.rm(dropIn, { force: true });
    await execSystemctl(["daemon-reload"], undefined, 10_000);
  }
  if (scheduled.code !== 0) {
    return refuse(
      `the restart hold could not be scheduled (${scheduled.stderr.trim() || `exit ${scheduled.code}`})`,
    );
  }
  return refuse(
    `the restart hold did not take effect (effective Restart=${restart || "unknown"}${forced ? `, RestartForceExitStatus=${forced}` : ""})`,
  );
}

/** Only root can create the run's transient unit, so an active one marks a held run. */
async function isServiceRestartHeld(runId: string | undefined): Promise<boolean> {
  if (process.platform !== "linux" || !runId || !RUN_ID.test(runId)) {
    return false;
  }
  return (
    (await execSystemctl(["is-active", "--quiet", holdUnit(runId)], undefined, 5_000)).code === 0
  );
}

/**
 * A held run's Doctor stops the old Gateway before the updater verifies the new package, so the
 * updater never probes a live old Gateway. A failed stop fails the Doctor: the updater then rolls
 * back and the waiter starts the held unit on the previous package once the updater exits.
 */
export async function stopHeldServiceUnit(
  runId: string | undefined,
): Promise<"not-held" | "stopped" | "stop-failed"> {
  if (!runId || !(await isServiceRestartHeld(runId))) {
    return "not-held";
  }
  const shown = await execSystemctl(
    ["show", holdUnit(runId), "-p", "Environment", "--value"],
    undefined,
    5_000,
  );
  const unit = /(?:^|\s)HELD_UNIT=(\S+)/u.exec(shown.stdout)?.[1];
  if (shown.code !== 0 || !unit || !UNIT_NAME.test(unit)) {
    return "stop-failed";
  }
  const stopped = await execSystemctl(["stop", unit], undefined, 120_000);
  return stopped.code === 0 ? "stopped" : "stop-failed";
}
