import fs from "node:fs/promises";
import path from "node:path";
import { ROOT_VALUE_FLAGS } from "../../cli-root-options.mjs";
import { GATEWAY_RUN_VALUE_FLAGS } from "../../gateway-run-argv.mjs";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../../gateway-shutdown-budget.mjs";
import { hasErrnoCode } from "../infra/errno.js";
import { LAUNCHER_CONFIG_URL } from "./launcher-config.generated.js";
import { LEGACY_ROLLBACK_SOURCE } from "./legacy-rollback-source.js";
import { LINK_SOURCE } from "./link-source.js";
import { MANIFEST_RESTORE_SOURCE } from "./rollback-source.js";

const LAUNCHER_FORMAT = 4;
export const TRIAL_BUDGET_MS = 20 * 60 * 1000;
const POST_UPGRADE_BUDGET_MS = 10 * 60 * 1000;

const LAUNCHER_SOURCE = String.raw`#!/usr/bin/env node
// OpenClaw launcher format: ${LAUNCHER_FORMAT}
import fs from "node:fs";
import path from "node:path";
import { fork, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const prefix = path.dirname(fileURLToPath(import.meta.url));
// A first-conversion fallback may still be a checkout/global package with its own forwarder.
process.env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED = "1";
const slot = path.join(prefix, "openclaw");
const trialFile = path.join(prefix, "releases", ".trial");
const budget = ${TRIAL_BUDGET_MS};
const postUpgradeBudget = ${POST_UPGRADE_BUDGET_MS};
const valueFlags = new Set(${JSON.stringify([...ROOT_VALUE_FLAGS, ...GATEWAY_RUN_VALUE_FLAGS, "--task-supervisor-child"])});
const args = process.argv.slice(2);
// Container routing belongs to the CLI, before any host Gateway start or retry.
const containerOption = args.find(arg => arg === "--" || arg === "--container" || arg.startsWith("--container="));
const containerTarget = process.env.OPENCLAW_CLI_CONTAINER_BYPASS !== "1" &&
  (process.env.OPENCLAW_CONTAINER?.trim() || (containerOption && containerOption !== "--"));
const childArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--task-supervisor") continue;
  if (args[i] === "--task-supervisor-child") { i++; continue; }
  if (args[i].startsWith("--task-supervisor-child=")) continue;
  childArgs.push(args[i]);
}
const positionals = [];
let literal = false;
let informational = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (literal || !arg.startsWith("-")) positionals.push(arg);
  else if (arg === "--") literal = true;
  else if (valueFlags.has(arg)) i++;
  else if (["-h", "--help", "-V", "--version"].includes(arg)) informational = true;
}
const gatewayRun = !containerTarget && !informational && positionals[0] === "gateway" &&
  (positionals.length === 1 || (positionals.length === 2 && positionals[1] === "run"));
globalThis[Symbol.for("openclaw.gitReleaseLauncher")] = fileURLToPath(import.meta.url);
const linked = (target) => path.resolve(prefix, target);
function readTrial() {
  try { return JSON.parse(fs.readFileSync(trialFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}
function writeTrial(record) {
  const temporary = trialFile + "." + process.pid;
  const fd = fs.openSync(temporary, "w", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, trialFile);
  // Windows cannot open a directory for fsync.
  if (process.platform !== "win32") {
    const dir = fs.openSync(path.dirname(trialFile), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}
${LEGACY_ROLLBACK_SOURCE}
${MANIFEST_RESTORE_SOURCE}
${LINK_SOURCE}
const failedAttempts = new Map();
function attemptKey(trial, n) {
  return JSON.stringify([trial.runId, trial.target, trial.buildId, n]);
}
function rollback(trial, reason) {
  const replay = trial.phase === "restoring";
  const manifest = readRestoreManifest(trial, replay);
  if (!replay) {
    trial.phase = "restoring";
    let stderrTail = "";
    for (let n = 1; n <= Math.min(2, trial.attempts); n++) {
      const attempt = failedAttempts.get(attemptKey(trial, n));
      reason += "; attempt " + n + ", last startup phase: " + (attempt?.phase ?? "unknown");
      if (attempt) reason += " (PID " + attempt.pid + ", " + attempt.elapsedMs + " ms, " + attempt.exit + ")";
      if (attempt && n === trial.attempts) stderrTail = attempt.stderrTail.toString("utf8");
    }
    trial.outcome = { status: "rolled-back", reason, stderrTail, at: Date.now() };
    if (manifest === null) {
      trial.restoring = [];
      const since = trial.createdAt - 1000;
      for (const generation of new Set([trial.buildId, trial.version].filter(Boolean))) {
        const suffix = ".pre-" + generation;
        const files = collectPreserved(path.dirname(prefix), suffix, since, 4, []);
        if (trial.config && !files.includes(trial.config) && (fs.lstatSync(trial.config + suffix, { throwIfNoEntry: false })?.ctimeMs ?? 0) >= since) files.push(trial.config);
        trial.restoring.push({ suffix, files });
      }
    }
    // The phase precedes every mutation; a killed restore replays its original record.
    writeTrial(trial);
  }
  if (manifest === null) {
    if (!trial.restoring) throw new Error("Update restore manifest is missing. Preserve the release and run openclaw triage.");
    for (const generation of new Set([trial.buildId, trial.version].filter(Boolean))) retirePlans(path.dirname(prefix), generation, trial.createdAt - 1000);
    for (const { suffix, files } of trial.restoring) restoreState(files, suffix);
  } else {
    restoreManifestFiles(manifest);
  }
  switchLink(trial.previous);
  trial.phase = "rolled-back";
  writeTrial(trial);
  console.error("openclaw: " + trial.outcome.reason + "; switched back to " + trial.previous);
  return trial;
}
function startRule(trial) {
  if (trial?.phase === "pending") {
    switchLink(trial.target);
    trial.phase = "trial";
    trial.createdAt = Date.now();
    trial.attempts = 0;
    writeTrial(trial);
  }
  if (trial?.phase === "restoring") return rollback(trial);
  if (trial?.phase === "trial") {
    if (Date.now() - trial.createdAt >= budget) return rollback(trial, "new build did not become ready in " + budget / 60000 + " min");
    if (trial.attempts >= 2) return rollback(trial, "new build failed to start");
    trial.attempts++;
    writeTrial(trial);
  }
  return trial;
}

if (!gatewayRun) {
  finishSwitch();
  process.argv[1] = path.join(slot, "dist", "entry.js");
  // Before activation the slot can still select the entry currently awaiting this launcher.
  await import(pathToFileURL(process.argv[1]).href + "?release-launcher");
} else {
  let child;
  let stopping = false;
  let killTimer;
  let budgetTimer;
  let restartTimer;
  let crashRestarts = 0;
  let consoleBound = false;
  // Monotonic marks: wall clocks can jump between the old child's exit and the new one's ready.
  let childExitedAt;
  let trialStoppedAt;
  function forceKill() {
    if (!child?.pid) return;
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      killer.on("error", (error) => console.error("openclaw: taskkill failed: " + error.message));
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  function stopChild(timeoutMs) {
    if (!child) return;
    if (child.connected) child.send({ type: "openclaw.stop" }, () => {});
    killTimer ??= setTimeout(forceKill, timeoutMs);
  }
  function shutdown() {
    if (stopping) return;
    stopping = true;
    clearTimeout(restartTimer);
    if (child) stopChild(${GATEWAY_SERVICE_STOP_TIMEOUT_MS});
    else process.exit(0);
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, shutdown);

  // Another Gateway can share this launcher. Only one that explicitly selects another config
  // and state directory leaves the trial alone; defaults or a failed resolution keep it shared.
  let selection;
  const canonical = (file) => {
    try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
  };
  function readOwnTrial() {
    const trial = readTrial();
    if (!trial?.config || !selection) return trial;
    if (canonical(selection.config) === canonical(trial.config)) return trial;
    return canonical(selection.stateDir) === canonical(path.dirname(prefix)) ? trial : null;
  }

  // Listening sockets the Gateway handed over. Holding them between children makes connections
  // queue in the kernel instead of being refused. The launcher never accepts on them.
  const holdsListeners = !process.versions.bun;
  const listeners = new Map();
  let listenerTimer;
  function releaseListeners() {
    clearTimeout(listenerTimer);
    for (const handle of listeners.values()) handle.close();
    listeners.clear();
  }
  function serveListenerMessage(target, message, handle) {
    if (!holdsListeners || typeof message.key !== "string") return;
    if (message.type === "openclaw.listener.hold" && handle) {
      listeners.get(message.key)?.close();
      listeners.set(message.key, handle);
    } else if (message.type === "openclaw.listener.take") {
      clearTimeout(listenerTimer);
      const held = listeners.get(message.key);
      const reply = { type: "openclaw.listener", key: message.key, held: Boolean(held) };
      if (target.connected) target.send(reply, held, { keepOpen: true }, () => {});
    }
  }

  async function start() {
    finishSwitch();
    // Loaded lazily: only a Gateway run needs the embedded resolver.
    selection ??= await import(${JSON.stringify(LAUNCHER_CONFIG_URL)})
      .then(({ run }) => run() ?? false)
      .catch(() => false);
    const owned = readOwnTrial();
    const switching = owned?.phase === "pending";
    const trial = startRule(owned);
    // The previous child stopped serving when it exited; this start switched to the candidate.
    if (switching && trial?.phase === "trial") trialStoppedAt = childExitedAt;
    // This optional platform module is runtime-selected from the release, never a recovery dependency.
    if (process.platform === "win32" && !consoleBound) {
      consoleBound = true;
      const kind = process.env.OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER;
      delete process.env.OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER;
      if (kind === "wscript" || kind === "cmd") {
        let timer;
        try {
          const binding = import(pathToFileURL(path.join(slot, "dist/process/supervisor/service-child-windows-task-launcher.js")).href);
          const timeout = Promise.withResolvers();
          timer = setTimeout(() => timeout.reject(new Error("binding timed out")), 2000);
          const module = await Promise.race([binding, timeout.promise]);
          module.bindWindowsTaskLauncher(kind);
        } catch (error) { console.error("openclaw: Windows console binding unavailable: " + error.message); }
        finally { clearTimeout(timer); }
      }
    }
    if (stopping) return;
    // A child that did not start this trial cannot settle it via later IPC or exit.
    function readChildTrial() {
      const current = readOwnTrial();
      if (current?.phase === "trial" && (trial?.phase !== "trial" || current.target !== trial.target)) {
        return null;
      }
      return current;
    }
    const startedAt = Date.now();
    let deadline = trial?.phase === "trial" ? trial.createdAt + budget : 0;
    let budgetReason = "new build did not become ready in " + budget / 60000 + " min";
    let budgetExpired = false;
    let usageExitCode;
    const expireBudget = () => { budgetExpired = true; stopChild(15000); };
    // A build that cannot take a held listener (rollback or downgrade) must find its port free.
    let takesListeners = false;
    try { takesListeners = JSON.parse(fs.readFileSync(path.join(slot, "package.json"), "utf8")).openclaw?.launcherListeners === true; } catch {}
    if (!takesListeners) releaseListeners();
    child = fork(path.join(slot, "dist", "index.js"), childArgs, {
      stdio: ["inherit", "inherit", "pipe", "ipc"],
      env: { ...process.env, OPENCLAW_LAUNCHER_IPC: "1", OPENCLAW_RELEASE_LAUNCHER_FORWARDED: "1", OPENCLAW_LAUNCHER_LISTENERS: holdsListeners ? "1" : "", OPENCLAW_LAUNCHER_HELD: [...listeners.keys()].join(",") },
      detached: process.platform !== "win32",
    });
    let attempt;
    if (trial?.phase === "trial") {
      try {
        if (linked(fs.readlinkSync(slot)) === linked(trial.target)) {
          attempt = { pid: child.pid ?? "unknown", started: performance.now(), stderrTail: Buffer.alloc(0) };
        }
      } catch { /* An unobservable release is not evidence about the candidate. */ }
    }
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      if (!attempt) return;
      // Keep only the phase identifier, even if later output displaces it from the tail.
      const text = attempt.stderrTail.subarray(-192).toString("utf8") + chunk.toString("utf8");
      for (const match of text.matchAll(/\[gateway\] startup (?:phase|trace): ([a-z][a-z0-9.-]{0,95}) (?:starting|\d+(?:\.\d+)?ms) total=(?:[\d.]+ms; stopped before ready; (failing: [^;\n"]{0,200}))?/g)) attempt.phase = match[2] ? match[1] + " (" + match[2] + ")" : match[1];
      attempt.stderrTail = chunk.length >= 8192
        ? Buffer.from(chunk.subarray(-8192))
        : Buffer.concat([attempt.stderrTail.subarray(Math.max(0, attempt.stderrTail.length + chunk.length - 8192)), chunk]);
    });
    const spawned = child;
    child.on("message", (message, handle) => {
      if (stopping || budgetExpired) return;
      if (message?.type?.startsWith("openclaw.listener.")) return serveListenerMessage(spawned, message, handle);
      if (message?.type === "openclaw.usage-error") {
        usageExitCode = message.exitCode;
        return;
      }
      if (message?.type !== "openclaw.ready" && message?.type !== "openclaw.trial") return;
      const current = readChildTrial();
      if (current?.phase === "trial" && Date.now() >= deadline) {
        expireBudget();
        return;
      }
      if (message.type === "openclaw.trial") {
        // One stage mark, not a heartbeat: later marks cannot extend this deadline.
        if (message.phase === "trial" && current?.phase === "trial" && Date.now() + postUpgradeBudget < deadline) {
          deadline = Date.now() + postUpgradeBudget;
          budgetReason = "The new version did not finish starting within " + postUpgradeBudget / 60000 + " minutes";
          clearTimeout(budgetTimer);
          budgetTimer = setTimeout(expireBudget, Math.max(0, deadline - Date.now()));
        }
        return;
      }
      if (current?.phase === "trial" && linked(current.target) === linked(fs.readlinkSync(slot)) && (!current.buildId || message.buildId === current.buildId)) {
        attempt = undefined;
        current.phase = "committed";
        const downtimeMs = trialStoppedAt === undefined ? undefined : Math.round(performance.now() - trialStoppedAt);
        current.outcome = { status: "succeeded", ...(message.buildId ? { buildId: message.buildId } : {}), ...(downtimeMs === undefined ? {} : { downtimeMs }), at: Date.now() };
        writeTrial(current);
        clearTimeout(budgetTimer);
      }
      if (child?.connected) child.send({ type: "openclaw.trial", trial: current }, () => {});
    });
    child.on("error", (error) => console.error("openclaw: Gateway child failed: " + error.message));
    child.once("exit", (code, signal) => {
      clearTimeout(killTimer); killTimer = undefined;
      clearTimeout(budgetTimer);
      child = undefined;
      childExitedAt = performance.now();
      if (attempt) {
        attempt.elapsedMs = Math.round(childExitedAt - attempt.started);
        attempt.exit = signal ? "signal " + signal : code === null ? "exit unknown" : "exit " + code;
        failedAttempts.set(attemptKey(trial, trial.attempts), attempt);
        if (failedAttempts.size > 2) failedAttempts.delete(failedAttempts.keys().next().value);
      }
      const exitCode = code ?? (signal ? 1 : 0);
      if (stopping) {
        if (signal && process.platform !== "win32") {
          process.off(signal, shutdown);
          return process.kill(process.pid, signal);
        }
        process.exit(exitCode);
      }
      const current = readChildTrial();
      const inTrial = current?.phase === "trial";
      if (current?.phase !== "trial" && code !== null && code > 0 && code === usageExitCode) process.exit(code);
      if (exitCode === 78 && current?.phase === "trial") rollback(current, "new build refused the configuration (exit 78)");
      if (budgetExpired && current?.phase === "trial") rollback(current, budgetReason);
      let delay = 0;
      if (exitCode !== 0 && current?.phase !== "trial" && !budgetExpired) {
        if (Date.now() - startedAt >= 5 * 60000) crashRestarts = 0;
        delay = [1000, 2000, 5000, 10000, 30000][Math.min(crashRestarts++, 4)];
      }
      // A failed or slow successor must not leave clients waiting on a socket nobody serves.
      // A failed or slow successor must not leave clients waiting on a socket nobody serves.
      // A failed update candidate is different: its retry or the previous build takes over next.
      clearTimeout(listenerTimer);
      if (exitCode !== 0 && !inTrial) releaseListeners();
      // The next Gateway takes the listener when it starts listening, ~80s after start on Windows.
      else listenerTimer = setTimeout(releaseListeners, 180000);
      restartTimer = setTimeout(() => { start().catch(fatal); }, delay);
    });
    if (trial?.phase === "trial") {
      budgetTimer = setTimeout(expireBudget, Math.max(0, deadline - Date.now()));
    }
  }
  function fatal(error) { console.error("openclaw: launcher failed: " + error.stack); process.exit(1); }
  await start();
}
`;

const publishedLauncherDigests = Object.values({
  "2026.12.1-beta.1": "f7ebf0b1c3e2c10fa39ab3330b087be685e1a89aafa77b66ce231fe2e0c9a5c1",
  "2026.12.1-beta.3": "bf65e99a0576f2ebbe41e2ba386fc0ae7dc47ace265c7312b425f5183642128a",
  "2026.12.1": "d83342e437d373eb3aca49c6f36db8b8d9351983c31397d0db6632f70d65c2cd",
  "2026.12.6-beta.2": "154b78d4b8f5d279b2d18d6bbd57a0e40b34cec48e6d0332ec78433d708ed6b7",
  "2026.12.9": "20a167a5e1308dccbc32fc53f832f784059a7a4ff9f37572d2f351f529a82530",
});

function resolveLauncherPath(prefix: string): string {
  return path.resolve(prefix, "openclaw-launcher.mjs");
}

export async function isManagedReleaseLauncher(
  entry: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const { hasReleaseUpdateOwner, resolvePrefix } = await import("./store.js");
  if (entry !== resolveLauncherPath(resolvePrefix(env)) || !(await hasReleaseUpdateOwner(env))) {
    return false;
  }
  const { readRegularFile } = await import("@openclaw/fs-safe/advanced");
  const { sha256Hex } = await import("@openclaw/normalization-core/node-crypto");
  const file = await readRegularFile({
    filePath: entry,
    maxBytes: Math.max(Buffer.byteLength(LAUNCHER_SOURCE), 128 * 1024),
  }).catch(() => null);
  return (
    file !== null &&
    (file.buffer.equals(Buffer.from(LAUNCHER_SOURCE)) ||
      publishedLauncherDigests.includes(sha256Hex(file.buffer)))
  );
}

export async function writeLauncher(prefix: string): Promise<string> {
  await fs.mkdir(prefix, { recursive: true });
  const launcher = resolveLauncherPath(prefix);
  const current = await fs.readFile(launcher, "utf8").catch((error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return null;
  });
  const format = current?.match(/^\/\/ OpenClaw launcher format: (\d+)$/m);
  if (current !== LAUNCHER_SOURCE && (!format || Number(format[1]) <= LAUNCHER_FORMAT)) {
    const temporary = `${launcher}.${process.pid}`;
    const handle = await fs.open(temporary, "w", 0o755);
    try {
      await handle.writeFile(LAUNCHER_SOURCE);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, launcher);
  }
  return launcher;
}
