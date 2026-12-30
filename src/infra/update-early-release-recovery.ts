import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { resolveStateDir } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import { escapeXml } from "../shared/xml.js";
import { VERSION } from "../version.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { readSchemaVersions, type SchemaVersions } from "./update-candidate-check-early-release.js";
import { waitForGatewayReady } from "./update-early-release-recovery-ready.js";
import {
  holdUpdateLock,
  recordOutcome,
  type RecoveryOutcome,
  type RecoveryPlan,
} from "./update-early-release-recovery-record.js";
import {
  gatewayServiceControl,
  recoveryJobRestarts,
  type CommandResult,
  type GatewayServiceControl,
  type RunCommand,
} from "./update-early-release-recovery-service.js";

export const EARLY_RELEASE_RECOVERY_FLAG = "--early-release-recovery";
const DRIVER_EXIT_TIMEOUT_MS = 30 * 60_000;
const COMMAND_TIMEOUT_MS = 60 * 60_000;
const MAX_RESTARTS = 2;

export const runRecoveryCommand: RunCommand = (argv, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    const take = (target: NodeJS.WriteStream) => (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-16_384);
      if (options.stream) {
        target.write(chunk);
      }
    };
    child.stdout.on("data", take(process.stdout));
    child.stderr.on("data", take(process.stderr));
    const timer = setTimeout(
      () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      },
      options.timeoutMs ?? resolveTimeoutMs("infra.update-early-release-recovery", 120_000),
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, output: String(error) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });

export const ok = (result: CommandResult) => result.code === 0;
export const commandTail = (result: CommandResult) =>
  result.output.trim().split("\n").slice(-6).join(" ").slice(-600);

export async function git(run: RunCommand, cwd: string, ...args: string[]) {
  return run(["git", "-C", cwd, ...args]);
}

export function processStart(pid: number): string | null {
  const start = Number.isSafeInteger(pid) && pid > 0 ? getFileLockProcessStartTime(pid) : null;
  return start === null ? null : String(start);
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function readJsonString(file: string, key: string): string | null {
  try {
    const value = safeParseJsonRecord(fs.readFileSync(file, "utf8"))?.[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

export const buildCommit = (root: string) =>
  readJsonString(path.join(root, "dist", "build-info.json"), "commit");

export function removeTree(dir: string) {
  const doomed = path.join(path.dirname(dir), `.removing-${path.basename(dir)}-${process.pid}`);
  fs.renameSync(dir, doomed);
  fs.rmSync(doomed, { recursive: true, force: true });
}

export const legacyLinkPath = (plan: Pick<RecoveryPlan, "prefix">) =>
  path.join(plan.prefix, "lib", "node_modules", "openclaw");

type RunnerDeps = {
  run: RunCommand;
  log: (line: string) => void;
  driverAlive: (driver: RecoveryPlan["driver"]) => boolean;
  restarts: (plan: RecoveryPlan) => Promise<number>;
  schema: () => SchemaVersions | null;
  service: GatewayServiceControl;
  stateDir: () => string;
  hold: (plan: RecoveryPlan) => ReturnType<typeof holdUpdateLock>;
  ready: (port: number | null) => Promise<boolean>;
  record: (outcome: RecoveryOutcome) => Promise<void>;
  finish: (plan: RecoveryPlan, facts: FinishFacts) => Promise<CommandResult>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

type FinishFacts = { downtimeMs?: number; runId?: string };

const REBUILD = "pnpm install --frozen-lockfile && pnpm build";
const FINISH = `${REBUILD} && openclaw gateway install --force`;
const savedPath = (file: string) => `${file}.before-update-recovery`;

function realpath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export async function runEarlyGitReleaseRecovery(
  plan: RecoveryPlan,
  deps: RunnerDeps = defaultRunnerDeps(plan),
): Promise<boolean> {
  const { run, log, service } = deps;
  const original = savedPath(plan.serviceFile);
  const legacy = legacyLinkPath(plan);
  const gateway = path.basename(plan.serviceFile);
  const definition = () => readText(plan.serviceFile);
  const names = (root: string) =>
    definition().includes(root) || definition().includes(escapeXml(root));
  const servesRelease = () => names(plan.release);
  const moved = () => !isDeepStrictEqual(deps.schema(), plan.schema);
  const unitPort = () =>
    Number(/--port(?:\s+|<\/string>\s*<string>)(\d+)/u.exec(definition())?.[1]) || null;
  const cli = (root: string, ...args: string[]) =>
    run([process.execPath, path.join(root, "openclaw.mjs"), ...args], {
      cwd: root,
      stream: true,
      timeoutMs: resolveTimeoutMs("infra.update-early-release-recovery.cli", 15 * 60_000),
    });
  const serve = async (root: string) => {
    const current = unitPort();
    const port = current ? ["--port", String(current)] : [];
    const before = await service.loaded();
    const installed = await cli(root, "gateway", "install", "--force", ...port, "--json");
    const entry = path.join(root, "dist");
    if (!names(entry)) {
      return { switched: false, ready: false, detail: commandTail(installed) };
    }
    const ready = ok(installed) && (await deps.ready(unitPort()));
    const after = await service.loaded();
    const started = after.pid !== before.pid && after.command.includes(entry);
    return { switched: true, ready: ready && started, detail: commandTail(installed) };
  };
  const keepEnablement = async () => {
    if (
      plan.supervisor === "systemd" &&
      plan.enabled === "disabled" &&
      !ok(await run(["systemctl", "--user", "disable", gateway]))
    ) {
      log(
        `the Gateway service could not be disabled again; run \`systemctl --user disable ${gateway}\``,
      );
    }
  };
  const removeRelease = async () => {
    if (fs.existsSync(path.dirname(plan.release))) {
      removeTree(path.dirname(plan.release));
      await git(run, plan.checkout, "worktree", "prune");
    }
  };
  const removeLegacyLink = () => {
    if (fs.lstatSync(legacy, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.rmSync(legacy);
    }
  };
  const restoreLegacyLink = () => {
    if (plan.legacyLink && !fs.lstatSync(legacy, { throwIfNoEntry: false })) {
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.symlinkSync(plan.legacyLink, legacy);
    }
  };
  const saveDefinition = () => {
    for (const file of plan.definitionFiles) {
      fs.copyFileSync(file, savedPath(file));
      fs.chmodSync(savedPath(file), fs.statSync(file).mode & 0o777);
    }
  };
  const restoreDefinition = () => {
    for (const file of plan.definitionFiles) {
      const saved = savedPath(file);
      if (!fs.existsSync(saved)) {
        continue;
      }
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, fs.readFileSync(saved), {
        mode: fs.statSync(saved).mode & 0o777,
      });
      fs.renameSync(temporary, file);
      fs.rmSync(saved);
    }
  };
  const dropUnchangedCopies = () => {
    for (const file of plan.definitionFiles) {
      const saved = savedPath(file);
      if (fs.existsSync(saved) && fs.readFileSync(saved).equals(fs.readFileSync(file))) {
        fs.rmSync(saved);
      }
    }
  };
  let fastForwarded = false;
  const migratedByRelease = () => fs.existsSync(original) && moved();
  const abandon = async (why: string) => {
    if (migratedByRelease()) {
      const failed = await fail(
        "early-release-recovery-stopped",
        `The recovery stopped: ${why}. Your databases were already migrated, so the Gateway service keeps ${servesRelease() ? "the new release" : "the checkout"}. ${kept()}`,
        `from the checkout run \`${FINISH}\``,
      );
      if ((await service.state()) !== "active") {
        await service.start(false);
      }
      return failed;
    }
    if (servesRelease()) {
      return notReady(`The recovery stopped: ${why}`);
    }
    const moves = fastForwarded
      ? ` The checkout's branch was fast-forwarded to ${plan.target.slice(0, 11)} but not rebuilt; the Gateway still serves the previous build.`
      : "";
    log(
      `stopped before changing the Gateway: ${why}.${moves} The next \`openclaw update\` tries again.`,
    );
    restoreLegacyLink();
    dropUnchangedCopies();
    const changed = plan.definitionFiles.some((file) => fs.existsSync(savedPath(file)));
    if (changed && (await service.stop())) {
      restoreDefinition();
    }
    if (changed || (await service.state()) !== "active") {
      await service.start(true);
    }
    await keepEnablement();
    await removeRelease();
    return false;
  };
  let heldRun: Awaited<ReturnType<typeof holdUpdateLock>> | undefined;
  const fail = async (reason: string, detail: string, nextAction: string, always = false) => {
    log(`${detail} Next step: ${nextAction}`);
    await keepEnablement();
    const migrated = always || moved();
    if (migrated) {
      removeLegacyLink();
    }
    if (migrated || heldRun) {
      await deps.record({
        plan,
        runId: heldRun?.runId,
        status: "failed",
        reason,
        detail,
        nextAction,
      });
    }
    return false;
  };
  const kept = () => `The service definition from before the recovery is kept at ${original}.`;
  const notReady = async (why: string) => {
    let unconfirmed = false;
    if (!moved() && fs.existsSync(original)) {
      unconfirmed = !(await service.stop());
      if (!unconfirmed && !moved()) {
        restoreDefinition();
        restoreLegacyLink();
        await service.start(true);
        await keepEnablement();
        const back = await deps.ready(unitPort());
        if (back) {
          await removeRelease();
        }
        const next = back
          ? `see ${service.describe} and ${plan.follow} for why the new release stopped, fix that, then run \`openclaw update\` again`
          : `see ${service.describe} for why the previous build does not start`;
        const detail = `${why}. Nothing was migrated, so the Gateway service starts the previous build again${back ? " and it serves" : `, which did not report ready either; the new release stays at ${path.dirname(plan.release)}`}.`;
        if (heldRun) {
          await deps.record({
            plan,
            runId: heldRun.runId,
            status: "failed",
            reason: "early-release-recovery-put-back",
            detail,
            nextAction: next,
          });
        }
        log(
          `${detail}${heldRun ? "" : " This is not recorded for `openclaw update status`, because recording through the new release would migrate the databases the previous build uses."} Next step: ${next}.`,
        );
        return false;
      }
    }
    const cause = unconfirmed
      ? "the Gateway service did not confirm it stopped, so whether the new release migrated your databases is unknown"
      : !fs.existsSync(original)
        ? "its definition from before the recovery is missing"
        : deps.schema()
          ? "your databases are no longer as the previous build left them"
          : "your databases could not be read, so whether they were migrated is unknown";
    const state = await service.state();
    const failed = await fail(
      "early-release-recovery-start-failed",
      `${why}, and ${cause}, so the previous build was not put back. ${state === "active" ? "The Gateway service still runs the new release." : `The Gateway service ${state === "failed" ? "had failed" : `was ${state || "not running"}`}; it starts the new release again, and the service manager restarts it after a failure.`} ${kept()}`,
      `see ${service.describe} for why the new release does not start, fix that, then from the checkout run \`${FINISH}\``,
      true,
    );
    if (state !== "active") {
      await service.start(false);
    }
    return failed;
  };

  const recover = async (): Promise<boolean> => {
    if (realpath(deps.stateDir()) !== realpath(plan.stateDir)) {
      log(
        `stopped before changing the Gateway: this job resolves the state directory ${deps.stateDir()}, not the service's ${plan.stateDir}. Next step: run \`openclaw update\` again from the checkout.`,
      );
      if (!servesRelease()) {
        await removeRelease();
      }
      return false;
    }
    const restarts = await deps.restarts(plan);
    if (restarts > MAX_RESTARTS) {
      const why = `The recovery was interrupted ${MAX_RESTARTS + 1} times`;
      if (!migratedByRelease()) {
        return servesRelease() ? notReady(why) : abandon("it was interrupted repeatedly");
      }
      return fail(
        "early-release-recovery-interrupted",
        `${why}; the Gateway service starts ${servesRelease() ? "the new release" : "the checkout"}.`,
        `from the checkout, run \`${FINISH}\``,
      );
    }
    log("waiting for the update that started this recovery to exit");
    const until = deps.now() + resolveTimeoutMs("infra.driver-exit", DRIVER_EXIT_TIMEOUT_MS);
    while (deps.driverAlive(plan.driver)) {
      if (deps.now() > until) {
        return abandon("the update that started it did not exit");
      }
      await deps.sleep(1000);
    }
    const head = (await git(run, plan.checkout, "rev-parse", "HEAD")).output.trim();
    if (head !== plan.target) {
      const branch = (await git(run, plan.checkout, "symbolic-ref", "-q", "--short", "HEAD"))
        .output;
      const dirty = await git(run, plan.checkout, "status", "--porcelain", "--untracked-files=no");
      if (branch.trim() !== plan.branch || !ok(dirty) || dirty.output.trim()) {
        return abandon("the checkout changed since the update checked it");
      }
      log(`fast-forwarding ${plan.branch} to ${plan.target}`);
      const merged = await git(run, plan.checkout, "merge", "--ff-only", "--quiet", plan.target);
      if (!ok(merged)) {
        return abandon(`the fast-forward failed (${commandTail(merged)})`);
      }
      if ((await git(run, plan.checkout, "rev-parse", "HEAD")).output.trim() !== plan.target) {
        return abandon(`the checkout's branch moved past ${plan.target.slice(0, 11)}`);
      }
      fastForwarded = true;
    }
    if (
      !servesRelease() &&
      buildCommit(plan.checkout) === plan.target &&
      moved() &&
      (await deps.ready(unitPort())) &&
      (await service.loaded()).command.includes(path.join(plan.checkout, "dist"))
    ) {
      heldRun = await deps.hold(plan);
      await keepEnablement();
      await deps.finish(plan, heldRun ? { runId: heldRun.runId } : {});
      return !fs.existsSync(plan.release);
    }
    let downtimeMs = 0;
    const switched = async (root: string) => {
      const started = deps.now();
      const result = await serve(root);
      downtimeMs += deps.now() - started;
      return result;
    };
    if (!servesRelease()) {
      if (restarts === 0 || !fs.existsSync(original)) {
        saveDefinition();
      }
      removeLegacyLink();
      log("restarting the Gateway on the new release; it migrates state at startup");
      const served = await switched(plan.release);
      if (!served.switched) {
        return abandon(
          `the Gateway service could not be moved to the new release (${served.detail})`,
        );
      }
      if (!served.ready) {
        return notReady("The new release did not report ready");
      }
    } else if (!(await deps.ready(unitPort()))) {
      return notReady("The new release did not report ready");
    }
    heldRun = await deps.hold(plan);
    if (!heldRun) {
      return fail(
        "early-release-recovery-update-running",
        "The Gateway serves the new release, but another update is running, so the checkout was not rebuilt.",
        `once it finishes, from the checkout run \`${FINISH}\``,
      );
    }
    const buildLock = path.join(plan.checkout, ".artifacts", "dist-artifacts.lock");
    const owner = safeParseJsonRecord(readText(path.join(buildLock, "owner.json")));
    const ownerStarted = Date.parse(String(owner?.startedAt));
    if (restarts > 0 && ownerStarted >= plan.plannedAt && !processStart(Number(owner?.pid))) {
      log(
        `releasing the build lock left by this recovery's interrupted build (PID ${String(owner?.pid)})`,
      );
      fs.rmSync(buildLock, { recursive: true, force: true });
    }
    const leftovers = `The kept release (${path.dirname(plan.release)}) and the older layout's releases under ${plan.prefix} stay on disk; after the rebuild nothing uses them.`;
    log("rebuilding the checkout while the Gateway serves the new release");
    for (const argv of [
      ["pnpm", "install", "--frozen-lockfile", "--config.confirmModulesPurge=false"],
      ["pnpm", "build"],
    ]) {
      const built = await run(argv, {
        cwd: plan.checkout,
        stream: true,
        timeoutMs: resolveTimeoutMs(
          "infra.update-early-release-recovery.command",
          COMMAND_TIMEOUT_MS,
        ),
      });
      if (!ok(built)) {
        return fail(
          "early-release-recovery-build-failed",
          `The Gateway serves OpenClaw ${VERSION} from the release the update built. \`${argv.join(" ")}\` failed in the checkout (${commandTail(built)}). ${kept()} ${leftovers}`,
          `fix the cause, then from the checkout run \`${FINISH}\``,
        );
      }
    }
    log("restarting the Gateway on the rebuilt checkout");
    const final = await switched(plan.checkout);
    if (!final.ready) {
      const back = await serve(plan.release);
      return fail(
        "early-release-recovery-switch-failed",
        `The rebuilt checkout did not become ready (${final.detail}); the Gateway ${back.ready ? "serves the new release again" : "could not be put back on the new release"}. ${kept()} ${leftovers}`,
        `see ${plan.follow}, then from the checkout run \`${FINISH}\``,
      );
    }
    await keepEnablement();
    const finished = await deps.finish(plan, {
      ...(restarts > 0 ? {} : { downtimeMs }),
      runId: heldRun.runId,
    });
    if (!ok(finished)) {
      log(`the rebuilt checkout serves, but cleanup did not finish (${commandTail(finished)})`);
    }
    return !fs.existsSync(plan.release);
  };

  try {
    return await recover();
  } catch (error) {
    const why = `The recovery stopped on an unexpected error (${String(error)})`;
    if (migratedByRelease()) {
      return await fail(
        "early-release-recovery-error",
        `${why}; the Gateway service starts ${servesRelease() ? "the new release" : "the checkout"}.`,
        `see ${plan.follow}, then from the checkout run \`${FINISH}\``,
      );
    }
    try {
      return await (servesRelease() ? notReady(why) : abandon(why));
    } catch (again) {
      log(
        `${why}, and putting the previous state back failed (${String(again)}). Next step: see ${plan.follow}.`,
      );
      return false;
    }
  } finally {
    await heldRun?.release();
  }
}

function listProcesses(): Array<{ pid: string; argv: string }> {
  if (fs.existsSync("/proc")) {
    return fs
      .readdirSync("/proc")
      .filter((pid) => /^\d+$/u.test(pid))
      .map((pid) => ({
        pid,
        argv: readText(`/proc/${pid}/cmdline`).replaceAll("\0", " "),
      }));
  }
  try {
    return execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
        return match ? [{ pid: match[1]!, argv: match[2]! }] : [];
      });
  } catch {
    return [];
  }
}

export async function finishEarlyGitReleaseRecovery(
  plan: RecoveryPlan,
  facts: FinishFacts,
  deps: Pick<RunnerDeps, "run" | "log" | "record"> & {
    processes?: () => Array<{ pid: string; argv: string }>;
  } = defaultRunnerDeps(plan),
) {
  const removed: string[] = [];
  const kept: string[] = [];
  const releases = path.join(plan.prefix, "releases");
  const trial = path.join(releases, ".trial");
  try {
    const record = safeParseJsonRecord(fs.readFileSync(trial, "utf8"));
    if (record && !("v" in record)) {
      fs.rmSync(trial);
      removed.push("the old-format trial");
    }
  } catch {}
  const legacy = legacyLinkPath(plan);
  if (fs.lstatSync(legacy, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.rmSync(legacy);
    removed.push("the old release link");
  }
  for (const dir of ["lib/node_modules", "lib"]) {
    try {
      fs.rmdirSync(path.join(plan.prefix, dir));
    } catch {}
  }
  const live = (deps.processes ?? listProcesses)();
  const doomed = [
    ...(fs.existsSync(releases) ? fs.readdirSync(releases) : [])
      .filter(
        (id) =>
          !id.startsWith(".") &&
          fs.existsSync(path.join(releases, id, "lib", "node_modules", "openclaw")),
      )
      .map((id) => path.join(releases, id)),
    path.dirname(plan.release),
  ];
  for (const dir of doomed.filter((candidate) => fs.existsSync(candidate))) {
    const others = live.filter(({ pid }) => ![process.pid, process.ppid].includes(Number(pid)));
    if (others.some(({ argv }) => argv.includes(dir))) {
      kept.push(dir);
      continue;
    }
    removeTree(dir);
    removed.push(path.relative(plan.prefix, dir));
  }
  await git(deps.run, plan.checkout, "worktree", "prune");
  for (const dir of [plan.prefix, releases]) {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (name.startsWith(".removing-") || name.startsWith(".recovery-start.stale-")) {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
  }
  const runners = live
    .filter(
      ({ pid, argv }) =>
        Number(pid) !== process.pid &&
        argv.includes(`${plan.checkout}/openclaw.mjs`) &&
        / node (run|start)\b/u.test(argv),
    )
    .map(({ pid }) => pid);
  const savedCopies = plan.definitionFiles.map(savedPath).filter((file) => fs.existsSync(file));
  const detail = [
    `Rebuilt the checkout at ${plan.target.slice(0, 11)} and moved the Gateway onto it.`,
    savedCopies.length
      ? `The service definition from before the recovery is kept at ${savedCopies.join(", ")}.`
      : "",
    removed.length ? `Removed ${removed.join(", ")}.` : "",
    kept.length ? `Kept ${kept.join(", ")}, still in use.` : "",
    runners.length
      ? `Node runner ${runners.join(", ")} still runs the code from before the rebuild; restart it.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  deps.log(detail);
  await deps.record({
    plan,
    ...(facts.runId ? { runId: facts.runId } : {}),
    status: "succeeded",
    reason: "early-release-recovered",
    detail,
    ...(facts.downtimeMs === undefined ? {} : { downtimeMs: facts.downtimeMs }),
    ...(runners.length
      ? { nextAction: "restart the node runner that runs from this checkout" }
      : {}),
  });
}

const earlyReleaseFinishArgs = (plan: RecoveryPlan, facts: FinishFacts) => [
  EARLY_RELEASE_RECOVERY_FLAG,
  JSON.stringify(plan),
  "finish",
  JSON.stringify(facts),
];

export function readEarlyGitReleaseRecoveryArgs(argv: readonly string[]) {
  // SAFETY: the plan is written by this same build (`--check` or the runner).
  const plan = JSON.parse(argv[0] ?? "") as RecoveryPlan;
  if (argv[1] !== "finish") {
    return { plan, finish: null };
  }
  const facts = safeParseJsonRecord(argv[2] ?? "");
  const [runId, downtimeMs] = [facts?.runId, facts?.downtimeMs];
  const finish: FinishFacts = {
    ...(typeof runId === "string" ? { runId } : {}),
    ...(typeof downtimeMs === "number" ? { downtimeMs } : {}),
  };
  return { plan, finish };
}

const log = (line: string) =>
  process.stdout.write(`[${new Date().toISOString()}] [openclaw update recovery] ${line}\n`);

const record = async (outcome: RecoveryOutcome) => {
  try {
    await recordOutcome(outcome);
  } catch (error) {
    log(
      `the outcome could not be recorded for \`openclaw update status\`: ${formatErrorMessage(error)}`,
    );
  }
};

export function defaultRunnerDeps(plan: RecoveryPlan): RunnerDeps {
  const service = gatewayServiceControl(plan, runRecoveryCommand);
  return {
    run: runRecoveryCommand,
    log,
    driverAlive: (driver) => processStart(driver.pid) === driver.start,
    restarts: (current) => recoveryJobRestarts(current, runRecoveryCommand),
    schema: () => readSchemaVersions(),
    service,
    stateDir: () => resolveStateDir(process.env),
    ready: async (port) => {
      if (!port) {
        return false;
      }
      const [{ readSourceConfigBestEffort }, { waitForGatewayHttpReadiness }] = await Promise.all([
        import("../config/io.runtime.js"),
        import("../cli/daemon-cli/restart-health-probe.js"),
      ]);
      const config = await readSourceConfigBestEffort().catch(() => ({}));
      const probe = async () =>
        (
          await waitForGatewayHttpReadiness({
            config,
            port,
            attempts: 5,
            deadlineAt:
              performance.now() +
              resolveTimeoutMs("infra.update-early-release-recovery.deadline-at", 5000),
            delayMs: 1000,
          })
        ).readyz === 200;
      return waitForGatewayReady(service, probe, { now: Date.now, log });
    },
    record,
    hold: holdUpdateLock,
    finish: (current, facts) => {
      const worker = resolveRuntimeWorkerUrl({
        ...runtimeProcessEntrypoints.updateMigratedFinalize,
        root: current.checkout,
      });
      return runRecoveryCommand(
        [process.execPath, fileURLToPath(worker), ...earlyReleaseFinishArgs(current, facts)],
        {
          cwd: current.checkout,
          stream: true,
          timeoutMs: resolveTimeoutMs("infra.update-early-release-recovery.finish", 10 * 60_000),
        },
      );
    },
    now: Date.now,
    sleep: (ms) => delay(ms),
  };
}
