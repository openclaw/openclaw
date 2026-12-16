import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSystemdUserUnitDir } from "../../systemd-unit-path.mjs";
import { resolveStateDir } from "../config/paths.js";
import {
  GATEWAY_SERVICE_SELECTOR_ENV_KEYS,
  resolveGatewayProfileSuffix,
} from "../daemon/constants.js";
import { resolveLaunchAgentGuiDomain } from "../daemon/launchd-runtime.js";
import {
  resolveLaunchAgentEnvFilePath,
  resolveLaunchAgentEnvWrapperPath,
} from "../daemon/launchd-service-files.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { resolveManagedGatewayServiceCommand } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { isPathInside } from "./path-guards.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import {
  readSchemaVersions,
  shellStatePath,
  type EarlyGitReleaseRecoveryStart,
  type EarlyGitReleaseSchemaChange,
  type SchemaVersions,
} from "./update-candidate-check-early-release.js";
import type { RecoveryPlan } from "./update-early-release-recovery-record.js";
import {
  describeRecoveryJob,
  isRecoveryJobRunning,
  startRecoveryJob,
  type RunCommand,
} from "./update-early-release-recovery-service.js";
import {
  buildCommit,
  EARLY_RELEASE_RECOVERY_FLAG,
  git,
  legacyLinkPath,
  ok,
  processStart,
  readJsonString,
  removeTree,
  runRecoveryCommand,
  commandTail,
} from "./update-early-release-recovery.js";

const MIN_FREE_BYTES = 4 * 1024 ** 3;

const PASSED_ENV = [
  "HOME",
  "PATH",
  "USER",
  "LANG",
  "TMPDIR",
  "PNPM_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "OPENCLAW_HOME",
  ...GATEWAY_SERVICE_SELECTOR_ENV_KEYS.filter((key) => key !== "OPENCLAW_STATE_DIR"),
  "OPENCLAW_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "COREPACK_HOME",
  "NODE_EXTRA_CA_CERTS",
];

function readProcess(pid: number): { parent: number; argv: string[] } | null {
  try {
    if (fs.existsSync("/proc")) {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return {
        parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
        argv: fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"),
      };
    }
    const shown = execFileSync("/bin/ps", ["-ww", "-o", "ppid=,command=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
    const match = /^\s*(\d+)\s+(.*)$/u.exec(shown.trim());
    return match ? { parent: Number(match[1]), argv: match[2]!.split(" ") } : null;
  } catch {
    return null;
  }
}

function findDriver(): RecoveryPlan["driver"] | undefined {
  let pid = process.ppid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const shown = readProcess(pid);
    const start = processStart(pid);
    if (!shown || !start) {
      return undefined;
    }
    if (shown.argv.includes("update") || shown.argv[0] === "openclaw") {
      return { pid, start };
    }
    pid = shown.parent;
  }
  return undefined;
}

function findOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function traceCommand(file: string): string | null {
  let current = file;
  for (let hop = 0; hop < 4; hop++) {
    const real = realpath(current);
    if (path.basename(real) === "openclaw.mjs") {
      return path.dirname(real);
    }
    let text = "";
    try {
      text = fs.readFileSync(real, "utf8").slice(-4096);
    } catch {}
    const target = /^# cmd-shim-target=(.+)$/mu.exec(text)?.[1];
    if (!target) {
      return null;
    }
    current = path.resolve(path.dirname(real), target.trim());
  }
  return null;
}

function realpath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export type StartDeps = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  run: RunCommand;
  freeBytes: (dir: string) => number;
  findDriver: () => RecoveryPlan["driver"] | undefined;
  readSchema: (env: NodeJS.ProcessEnv) => SchemaVersions | null;
  readService: (env: NodeJS.ProcessEnv) => Promise<{
    sourcePath?: string;
    entry?: string;
    environment?: Record<string, string>;
  } | null>;
  guiDomain: () => string;
};

async function readGatewayService(env: NodeJS.ProcessEnv) {
  const command = await resolveGatewayService().readCommand(env, { requireEffective: true });
  const managed = resolveManagedGatewayServiceCommand(command);
  if (!command || !managed) {
    return null;
  }
  const index = resolveServiceEntrypointIndex(managed.programArguments);
  return {
    sourcePath: command.sourcePath,
    entry: index === undefined ? undefined : managed.programArguments[index],
    environment: managed.environment,
  };
}

const defaultStartDeps = (): StartDeps => ({
  platform: process.platform,
  env: process.env,
  run: runRecoveryCommand,
  freeBytes: (dir) => {
    const stats = fs.statfsSync(dir);
    return stats.bavail * stats.bsize;
  },
  findDriver,
  readSchema: readSchemaVersions,
  readService: readGatewayService,
  guiDomain: resolveLaunchAgentGuiDomain,
});

async function resolveSupervisor(
  change: EarlyGitReleaseSchemaChange,
  deps: StartDeps,
): Promise<
  | {
      supervisor: RecoveryPlan["supervisor"];
      unit: string;
      domain?: string;
      log?: string;
      serviceDir: string;
    }
  | { reason: string }
> {
  const { env, run } = deps;
  const home = env.HOME || os.homedir();
  if (deps.platform === "linux") {
    if (!ok(await run(["systemctl", "--user", "show", "--property=Version"]))) {
      return { reason: "no systemd user manager is reachable" };
    }
    return {
      supervisor: "systemd",
      unit: `openclaw-update-recovery${resolveGatewayProfileSuffix(env.OPENCLAW_PROFILE)}`,
      serviceDir: resolveSystemdUserUnitDir(home, env.XDG_CONFIG_HOME),
    };
  }
  if (deps.platform === "darwin") {
    const domain = deps.guiDomain();
    if (!ok(await run(["launchctl", "print", domain]))) {
      return { reason: `launchd's ${domain} domain is not available (no desktop login session)` };
    }
    const profile = env.OPENCLAW_PROFILE?.trim();
    return {
      supervisor: "launchd",
      unit: `ai.openclaw.update-recovery${profile && profile !== "default" ? `.${profile}` : ""}`,
      domain,
      log: path.join(change.stateDir, "logs", "update-recovery.log"),
      serviceDir: path.join(home, "Library", "LaunchAgents"),
    };
  }
  return { reason: "it runs only with a Linux systemd user service or a macOS launchd Gateway" };
}

async function isGatewayRunning(
  supervisor: RecoveryPlan["supervisor"],
  serviceFile: string,
  domain: string | undefined,
  run: RunCommand,
): Promise<boolean> {
  if (supervisor === "launchd") {
    const label = path.basename(serviceFile, ".plist");
    const printed = await run(["launchctl", "print", `${domain}/${label}`]);
    return ok(printed) && /^\tstate = running$/mu.test(printed.output);
  }
  const shown = await run(["systemctl", "--user", "is-active", path.basename(serviceFile)]);
  return shown.output.trim() === "active";
}

async function planRecovery(
  change: EarlyGitReleaseSchemaChange,
  deps: StartDeps,
): Promise<{ plan: RecoveryPlan } | { reason: string } | { running: RecoveryPlan["supervisor"] }> {
  const { env, run } = deps;
  const manager = await resolveSupervisor(change, deps);
  if ("reason" in manager) {
    return manager;
  }
  const { supervisor, unit, domain } = manager;
  if (await isRecoveryJobRunning(supervisor, unit, domain, run)) {
    return { running: supervisor };
  }
  const job = describeRecoveryJob(supervisor, unit, domain, manager.log ?? "");
  if (!change.pending) {
    return {
      reason: `an earlier automatic recovery stopped after migrating (log: ${job.log})`,
    };
  }
  const common = await git(
    run,
    change.root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const commonDir = common.output.trim();
  const target = (await git(run, change.root, "rev-parse", "HEAD")).output.trim();
  if (!ok(common) || path.basename(commonDir) !== ".git" || !/^[0-9a-f]{40}$/u.test(target)) {
    return { reason: "the release is not a worktree of a Git checkout" };
  }
  const checkout = path.dirname(commonDir);
  const branch = await git(run, checkout, "symbolic-ref", "-q", "--short", "HEAD");
  if (!ok(branch)) {
    return { reason: "the checkout is not on a branch" };
  }
  const dirty = await git(run, checkout, "status", "--porcelain", "--untracked-files=no");
  if (!ok(dirty) || dirty.output.trim()) {
    return { reason: "the checkout has uncommitted changes to tracked files" };
  }
  if (!ok(await git(run, checkout, "merge-base", "--is-ancestor", "HEAD", target))) {
    return { reason: `the checkout's branch cannot fast-forward to ${target.slice(0, 11)}` };
  }
  const ahead = await git(run, checkout, "rev-list", "--count", "@{upstream}..HEAD");
  if (!ok(ahead)) {
    return { reason: "the checkout's branch has no upstream" };
  }
  if (Number(ahead.output.trim()) > 0) {
    return { reason: "the checkout's branch has local commits that are not upstream" };
  }
  if (!ok(await git(run, checkout, "merge-base", "--is-ancestor", target, "@{upstream}"))) {
    return { reason: `the checkout's upstream does not contain ${target.slice(0, 11)}` };
  }
  if (Math.min(deps.freeBytes(checkout), deps.freeBytes(change.prefix)) < MIN_FREE_BYTES) {
    return { reason: "less than 4 GiB is free for the rebuild" };
  }
  if (!ok(await run(["pnpm", "--version"], { cwd: checkout }))) {
    return { reason: "pnpm is not on PATH" };
  }
  const service = await deps.readService(env).catch(() => null);
  const managed = supervisor === "launchd" ? "a launchd LaunchAgent" : "a systemd user service";
  if (
    !service?.sourcePath ||
    !isPathInside(manager.serviceDir, service.sourcePath) ||
    (supervisor === "launchd" && !service.sourcePath.endsWith(".plist"))
  ) {
    return { reason: `the Gateway is not ${managed} of this user` };
  }
  const serviceStateDir = resolveStateDir({ HOME: env.HOME, ...service.environment });
  if (realpath(serviceStateDir) !== realpath(change.stateDir)) {
    return { reason: "the Gateway service uses another state directory" };
  }
  const toplevel = async (dir: string) => {
    const shown = await git(run, dir, "rev-parse", "--show-toplevel");
    return ok(shown) ? realpath(shown.output.trim()) : null;
  };
  const launcher = path.join(change.prefix, "openclaw-launcher.mjs");
  const legacyPath = legacyLinkPath(change);
  const legacy = realpath(legacyPath);
  const entry = service.entry ? realpath(service.entry) : "";
  if (
    entry !== launcher &&
    (!entry || (await toplevel(path.dirname(entry))) !== realpath(checkout))
  ) {
    return { reason: "the Gateway service runs another installation" };
  }
  const cli = findOnPath("openclaw", env);
  const cliRoot = cli ? traceCommand(cli) : null;
  if (cli && !cliRoot) {
    return { reason: "the `openclaw` command on PATH could not be traced to an installation" };
  }
  if (cliRoot && (await toplevel(cliRoot)) !== realpath(checkout)) {
    return { reason: "the `openclaw` command on PATH runs another installation" };
  }
  if (cli) {
    const version = await run([cli, "--version"]);
    const commit = /\(([0-9a-f]{7,40})\)/u.exec(version.output)?.[1];
    const serving = [buildCommit(checkout), buildCommit(legacy)].flatMap((sha) => sha ?? []);
    if (!commit || !serving.some((sha) => sha.startsWith(commit))) {
      return { reason: "the `openclaw` command on PATH runs another build" };
    }
  } else if (entry === launcher) {
    return {
      reason:
        "the installation the Gateway service runs could not be identified (it starts the release launcher and `openclaw` is not on PATH)",
    };
  }
  if (!(await isGatewayRunning(supervisor, service.sourcePath, domain, run))) {
    return { reason: "the Gateway service is not running" };
  }
  const gateway = path.basename(service.sourcePath);
  const enabled =
    supervisor === "systemd"
      ? (await run(["systemctl", "--user", "is-enabled", gateway])).output.trim()
      : "enabled";
  const schema = deps.readSchema(env);
  if (!schema) {
    return { reason: "the database schema versions could not be read" };
  }
  const driver = deps.findDriver();
  if (!driver) {
    return { reason: "the updater process could not be identified" };
  }
  const label = path.basename(service.sourcePath, ".plist");
  const serviceEnv = { ...env, ...service.environment };
  const definitionFiles = [
    service.sourcePath,
    ...(supervisor === "launchd"
      ? [
          resolveLaunchAgentEnvFilePath(serviceEnv, label),
          resolveLaunchAgentEnvWrapperPath(serviceEnv, label),
        ]
      : []),
  ].filter((file, index) => index === 0 || fs.existsSync(file));
  let legacyLink: string | null = null;
  try {
    legacyLink = fs.readlinkSync(legacyPath);
  } catch {}
  return {
    plan: {
      supervisor,
      unit,
      ...(domain ? { domain } : {}),
      ...(manager.log ? { log: manager.log } : {}),
      follow: supervisor === "launchd" ? `the recovery log ${manager.log}` : `\`${job.log}\``,
      checkout,
      branch: branch.output.trim(),
      target,
      release: path.join(change.prefix, "recovery", "openclaw"),
      prefix: change.prefix,
      stateDir: change.stateDir,
      serviceFile: service.sourcePath,
      definitionFiles,
      legacyLink,
      enabled,
      schema,
      fromVersion: readJsonString(path.join(checkout, "package.json"), "version") ?? "unknown",
      driver,
      plannedAt: Date.now(),
    },
  };
}

function followJob(
  plan: Pick<RecoveryPlan, "supervisor" | "unit" | "domain" | "log" | "stateDir">,
  env: NodeJS.ProcessEnv,
) {
  const log =
    plan.supervisor === "launchd"
      ? `tail -f ${shellStatePath(plan.stateDir, env, "logs/update-recovery.log").path}`
      : "";
  return describeRecoveryJob(plan.supervisor, plan.unit, plan.domain, log);
}

export async function startEarlyGitReleaseRecovery(
  change: EarlyGitReleaseSchemaChange,
  deps: StartDeps = defaultStartDeps(),
): Promise<EarlyGitReleaseRecoveryStart> {
  const planned = await planRecovery(change, deps).catch((error: unknown) => ({
    reason: `its preconditions could not be read (${String(error)})`,
  }));
  const running = (supervisor: RecoveryPlan["supervisor"], unit: string, domain?: string) => ({
    started: false as const,
    running: followJob({ supervisor, unit, domain, stateDir: change.stateDir }, deps.env),
  });
  if ("running" in planned) {
    const manager = await resolveSupervisor(change, deps);
    return "reason" in manager
      ? { started: false, reason: manager.reason }
      : running(planned.running, manager.unit, manager.domain);
  }
  if ("reason" in planned) {
    return { started: false, reason: planned.reason };
  }
  const { plan } = planned;
  const lock = path.join(plan.prefix, ".recovery-start");
  const owner = `${process.pid} ${processStart(process.pid) ?? ""}`;
  if (!takeStartLock(lock, owner)) {
    return running(plan.supervisor, plan.unit, plan.domain);
  }
  try {
    return await keepAndStart(change, plan, deps);
  } catch (error) {
    return { started: false, reason: `the built release could not be kept (${String(error)})` };
  } finally {
    if (readText(path.join(lock, "owner")) === owner) {
      removeTree(lock);
    }
  }
}

function takeStartLock(lock: string, owner: string): boolean {
  const staged = `${lock}.${process.pid}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    fs.rmSync(staged, { recursive: true, force: true });
    fs.mkdirSync(staged);
    fs.writeFileSync(path.join(staged, "owner"), owner);
    try {
      fs.renameSync(staged, lock);
      return true;
    } catch {
      fs.rmSync(staged, { recursive: true, force: true });
    }
    const seen = readText(path.join(lock, "owner"));
    const [pid, start = ""] = seen.split(" ");
    try {
      if (!seen || (process.kill(Number(pid), 0) && (processStart(Number(pid)) ?? "") === start)) {
        if (seen) {
          return false;
        }
        continue;
      }
    } catch {}
    try {
      fs.renameSync(lock, `${lock}.stale-${pid}-${start}`);
    } catch {}
  }
  return false;
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

async function keepAndStart(
  change: EarlyGitReleaseSchemaChange,
  plan: RecoveryPlan,
  deps: StartDeps,
): Promise<EarlyGitReleaseRecoveryStart> {
  const run = deps.run;
  const follow = followJob(plan, deps.env);
  if (await isRecoveryJobRunning(plan.supervisor, plan.unit, plan.domain, run)) {
    return { started: false, running: follow };
  }
  if (fs.existsSync(path.dirname(plan.release))) {
    removeTree(path.dirname(plan.release));
    await git(run, plan.checkout, "worktree", "prune");
  }
  fs.mkdirSync(path.dirname(plan.release));
  const moved = await git(run, plan.checkout, "worktree", "move", change.root, plan.release);
  if (!ok(moved)) {
    fs.rmSync(path.dirname(plan.release), { recursive: true, force: true });
    return {
      started: false,
      reason: `the built release could not be kept (${commandTail(moved)})`,
    };
  }
  const worker = resolveRuntimeWorkerUrl({
    ...runtimeProcessEntrypoints.updateMigratedFinalize,
    root: plan.release,
  });
  const environment = Object.fromEntries([
    ...PASSED_ENV.flatMap((key) => (deps.env[key] ? [[key, deps.env[key]!]] : [])),
    ...(deps.env.OPENCLAW_STATE_DIR ? [["OPENCLAW_STATE_DIR", path.resolve(change.stateDir)]] : []),
  ]);
  const failed = await startRecoveryJob({
    plan,
    run,
    programArguments: [
      process.execPath,
      fileURLToPath(worker),
      EARLY_RELEASE_RECOVERY_FLAG,
      JSON.stringify(plan),
    ],
    environment,
  });
  if (failed) {
    if (ok(await git(run, plan.checkout, "worktree", "move", plan.release, change.root))) {
      fs.rmSync(path.dirname(plan.release), { recursive: true, force: true });
    }
    return { started: false, reason: failed };
  }
  return { started: true, job: follow, target: plan.target };
}
