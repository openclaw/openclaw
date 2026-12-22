// The node supervisor must select its runtime before importing config or SQLite.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveOpenClawCliInvocation } from "./cli-invocation.mjs";

const CHILD_ARGUMENT = "--openclaw-node-host-child";
const MANAGED_CHILD_ARGUMENT = "--openclaw-node-host-managed-child";
const RESUME_CHILD_ARGUMENT = "--openclaw-node-host-resume-child";
const PIPE_CHILD_ARGUMENT = "--openclaw-node-host-pipe-child";
const MANAGED_PIPE_CHILD_ARGUMENT = "--openclaw-node-host-managed-pipe-child";
const CHANNEL_MARKER = Symbol.for("openclaw.node-host.launcher-channel");
const CHILD_MARKER = Symbol.for("openclaw.node-host.launcher-child");
const MANAGED_STATE_MARKER = Symbol.for("openclaw.node-host.managed-state-path");
const RESTART_INTERVAL_MS = 12 * 60 * 60 * 1_000;
const READY_TIMEOUT_MS = 5 * 60 * 1_000;
// Leases are empty process-lifetime files named `<pid>-<start>-<random>` under
// `releases/.leases/<generation>/`, the layout package releases already use.
const RUNTIME_LEASE_DIRECTORY = ".leases";
const RUNTIME_LEASE_NAME = /^(\d+)-(\d+|unknown)-[0-9a-f]+$/u;
// A generation advertises that every process serving it leases it first.
const RUNTIME_LEASE_CAPABILITY = "nodeRuntimeLease";
const ROOT_VALUE_FLAGS = new Set(["--profile", "--log-level", "--container"]);
const ROOT_BOOLEAN_FLAGS = new Set(["--dev", "--no-color"]);
const normalize = (value) => {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "undefined" && trimmed !== "null" ? trimmed : undefined;
};

// This protocol carries JSON messages only. Ordinary stream reads cannot import
// SCM_RIGHTS descriptors; no Node IPC API or global process method is patched.
class LauncherMessageChannel extends EventEmitter {
  connected = true;
  pending = Buffer.alloc(0);
  writes = 0;

  constructor(stream) {
    super();
    this.stream = stream;
    const disconnected = () => {
      if (!this.connected) {
        return;
      }
      this.connected = false;
      this.emit("disconnect");
    };
    stream.on("error", disconnected);
    stream.on("close", disconnected);
    stream.on("end", () => stream.destroy());
    stream.on("data", (chunk) => {
      this.pending = Buffer.concat([this.pending, chunk]);
      try {
        while (this.pending.length >= 4) {
          const size = this.pending.readUInt32BE(0);
          if (size === 0 || size > 1024 * 1024) {
            throw new Error("Invalid node launcher frame size.");
          }
          if (this.pending.length < size + 4) {
            break;
          }
          const message = JSON.parse(this.pending.subarray(4, size + 4).toString("utf8"));
          this.pending = this.pending.subarray(size + 4);
          this.emit("message", message);
        }
      } catch (error) {
        stream.destroy(error);
      }
    });
  }

  send(message, callback) {
    try {
      if (!this.connected) {
        throw new Error("The node launcher channel is closed.");
      }
      const bytes = Buffer.from(JSON.stringify(message));
      if (
        bytes.length > 1024 * 1024 ||
        this.writes >= 256 ||
        this.stream.writableLength + bytes.length + 4 > 4 * 1024 * 1024
      ) {
        throw new Error("The node launcher channel capacity was exceeded.");
      }
      const frame = Buffer.allocUnsafe(bytes.length + 4);
      frame.writeUInt32BE(bytes.length);
      bytes.copy(frame, 4);
      this.writes++;
      this.stream.write(frame, (error) => {
        this.writes--;
        callback(error);
      });
    } catch (error) {
      queueMicrotask(() => callback(error));
    }
  }

  ref() {
    this.stream.ref();
  }
  unref() {
    this.stream.unref();
  }
}

function parseInvocation(args, env) {
  const words = [];
  const rootArgs = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      break;
    }
    if (["--help", "-h", "--version", "-V", "-v"].includes(arg)) {
      return null;
    }
    if (arg === "--ephemeral") {
      return null;
    }
    const [flag, ...parts] = arg.split("=");
    if (flag === "--container" || normalize(env.OPENCLAW_CONTAINER)) {
      return null;
    }
    if (ROOT_VALUE_FLAGS.has(flag)) {
      const rawValue = parts.length ? parts.join("=") : args[++index];
      const value = rawValue?.trim();
      if (!value || value.startsWith("-")) {
        return null;
      }
      rootArgs.push(arg, ...(parts.length ? [] : [rawValue]));
      continue;
    }
    if (ROOT_BOOLEAN_FLAGS.has(arg)) {
      rootArgs.push(arg);
      continue;
    }
    if (words.length === 1 && words[0] === "node") {
      if (flag === "--commands") {
        if (!parts.length) {
          index += 1;
        }
        continue;
      }
      if (arg === "--all-commands") {
        continue;
      }
    }
    words.push(arg);
  }
  const nodeRun = words[0] === "node" && words[1] === "run";
  // Foreground enrollment is supervised like `node run`; it hands back `node run` restart args.
  const enroll =
    (words[0] === "connect" || (words[0] === "node" && words[1] === "join")) &&
    !words.includes("--service");
  return nodeRun || enroll ? { rootArgs } : null;
}

function readPackage(packageRoot) {
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  if (manifest.name !== "openclaw" || typeof manifest.version !== "string") {
    throw new Error("The selected node runtime is not an OpenClaw package.");
  }
  return manifest;
}

function resolveManagedRuntime(runtimeRoot, runtimeDirectory, expectedVersion) {
  const releases = realpathSync(path.join(runtimeDirectory, "releases"));
  const resolved = realpathSync(runtimeRoot);
  if (path.dirname(resolved) !== releases) {
    throw new Error("The selected node runtime is outside the managed releases directory.");
  }
  const packageRoot = [
    path.join(resolved, "lib", "node_modules", "openclaw"),
    path.join(resolved, "node_modules", "openclaw"),
  ].find((candidate) => existsSync(path.join(candidate, "package.json")));
  if (!packageRoot || !realpathSync(packageRoot).startsWith(`${resolved}${path.sep}`)) {
    throw new Error("The selected node runtime has no private OpenClaw package.");
  }
  const manifest = readPackage(packageRoot);
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error("The selected node runtime version changed before activation.");
  }
  for (const filename of ["openclaw.mjs", "node-host-launcher.mjs"]) {
    if (!existsSync(path.join(packageRoot, filename))) {
      throw new Error(`The selected node runtime is missing ${filename}.`);
    }
  }
  if (
    !existsSync(path.join(packageRoot, "dist", "entry.js")) &&
    !existsSync(path.join(packageRoot, "dist", "entry.mjs"))
  ) {
    throw new Error("The selected node runtime is missing its built entry point.");
  }
  return {
    runtimeRoot: resolved,
    packageRoot,
    manifest,
    entryPath: path.join(packageRoot, "openclaw.mjs"),
  };
}

function resolveCurrentRuntime(runtimeDirectory) {
  // A Windows junction swap can leave the previous selector until publication completes.
  // Retry current after the backup in case a concurrent publisher finished between reads.
  for (const name of ["current", "current.previous", "current"]) {
    const selector = path.join(runtimeDirectory, name);
    try {
      const activatedAt = lstatSync(selector).mtimeMs;
      return { ...resolveManagedRuntime(selector, runtimeDirectory), activatedAt };
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return undefined;
}

function assertCompatibleSchemas(previous, candidate) {
  const before = previous.openclaw?.schemaVersions;
  const after = candidate.openclaw?.schemaVersions;
  if (
    !before ||
    !after ||
    !Number.isInteger(before.state) ||
    !Number.isInteger(before.agent) ||
    before.state !== after.state ||
    before.agent !== after.agent
  ) {
    throw new Error("Automatic node activation cannot change database schema versions.");
  }
}

function claimActivation(runtimeDirectory) {
  mkdirSync(runtimeDirectory, { recursive: true });
  const lock = path.join(runtimeDirectory, "activation.lock");
  const owner = `${process.pid}:${randomUUID()}`;
  let descriptor;
  try {
    descriptor = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
    throw new Error(
      `A node activation lock already exists at ${lock}. If no node update is running, remove that stale lock and retry.`,
      { cause: error },
    );
  }
  const identity = fstatSync(descriptor);
  try {
    writeFileSync(descriptor, owner);
  } finally {
    closeSync(descriptor);
  }
  return () => {
    try {
      const observed = lstatSync(lock);
      if (
        observed.dev === identity.dev &&
        observed.ino === identity.ino &&
        readFileSync(lock, "utf8") === owner
      ) {
        unlinkSync(lock);
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        process.stderr.write(
          `openclaw: could not release node activation lock: ${error.message}\n`,
        );
      }
    }
  };
}

function assertRestartInterval(runtimeDirectory, lastAcceptedRestartAt) {
  if (
    lastAcceptedRestartAt !== undefined &&
    performance.now() - lastAcceptedRestartAt < RESTART_INTERVAL_MS
  ) {
    throw new Error("An automatic node restart was attempted within the last 12 hours.");
  }
  const current = resolveCurrentRuntime(runtimeDirectory);
  if (current && Date.now() - current.activatedAt < RESTART_INTERVAL_MS) {
    throw new Error("A node runtime was activated within the last 12 hours.");
  }
}

function realpathIfExists(target) {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function mtimeIfExists(target) {
  try {
    return lstatSync(target).mtimeMs;
  } catch {
    return undefined;
  }
}

function runtimeLeaseDirectory(releases, generation) {
  return path.join(releases, RUNTIME_LEASE_DIRECTORY, generation);
}

/**
 * Advertises the generation this supervisor is serving so a competing supervisor
 * never reclaims a release whose code is still executing. The lease names the
 * process that holds it and disappears when the supervisor exits; a lease left by
 * a dead process is ignored.
 */
function writeRuntimeLease(runtimeDirectory, runtimeRoot) {
  const releases = realpathSync(path.join(runtimeDirectory, "releases"));
  const resolved = realpathSync(runtimeRoot);
  if (path.dirname(resolved) !== releases) {
    throw new Error("The leased node runtime is outside the managed releases directory.");
  }
  const directory = runtimeLeaseDirectory(releases, path.basename(resolved));
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${process.pid}-unknown-${randomBytes(4).toString("hex")}`);
  writeFileSync(file, "");
  return file;
}

function removeRuntimeLease(file) {
  try {
    unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") {
      process.stderr.write(
        `openclaw: could not release the node runtime lease: ${error.message}\n`,
      );
    }
  }
}

/**
 * Reads the processes that still serve one generation. A lease that cannot be
 * understood means use cannot be established, so reclamation must defer.
 */
function readRuntimeLeases(releases, generation) {
  const directory = runtimeLeaseDirectory(releases, generation);
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { live: 0, certain: true };
    }
    process.stderr.write(
      `openclaw: could not read the node runtime leases for ${generation}: ${error.message}; deferring superseded runtime cleanup\n`,
    );
    return { live: 0, certain: false };
  }
  let live = 0;
  let certain = true;
  for (const name of names) {
    const match = RUNTIME_LEASE_NAME.exec(name);
    if (!match) {
      // An unreadable lease name keeps the generation.
      certain = false;
      continue;
    }
    const pid = Number(match[1]);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = error.code !== "ESRCH";
    }
    if (alive) {
      live += 1;
      continue;
    }
    try {
      unlinkSync(path.join(directory, name));
    } catch (error) {
      if (error.code !== "ENOENT") {
        certain = false;
      }
    }
  }
  if (!certain) {
    process.stderr.write(
      `openclaw: could not read a node runtime lease for ${generation}; deferring superseded runtime cleanup\n`,
    );
  }
  return { live, certain };
}

/** Whether every process serving this generation leases it before running it. */
function advertisesRuntimeLease(packageRoot) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    return manifest?.openclaw?.[RUNTIME_LEASE_CAPABILITY] === 1;
  } catch {
    return false;
  }
}

/**
 * Reclaims generations installed before the previously active one. A newer install
 * may belong to another node that staged or is still installing it, a generation
 * advertising runtime leases stays while a live lease names it, and a generation
 * that predates runtime leases stays because a supervisor running without a lease
 * cannot be excluded. Only the activated and previously active selectors, plus
 * generations with live leases, survive. Any unreadable lease defers cleanup.
 */
function pruneReleasedRuntimes(runtimeDirectory, retained, cutoffMtime) {
  if (cutoffMtime === undefined) {
    return;
  }
  const releases = path.join(runtimeDirectory, "releases");
  let entries;
  try {
    entries = fs.readdirSync(releases, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  const keep = new Set();
  for (const candidate of retained) {
    const resolved = realpathIfExists(candidate);
    if (resolved) {
      keep.add(resolved);
    }
  }
  for (const entry of entries) {
    // Staging directories, lease records and other policy stores are not generations.
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const target = path.join(releases, entry.name);
    const installedAt = mtimeIfExists(target);
    if (installedAt === undefined || installedAt >= cutoffMtime) {
      continue;
    }
    const resolved = realpathIfExists(target);
    if (resolved === undefined || keep.has(resolved)) {
      continue;
    }
    let packageRoot;
    try {
      ({ packageRoot } = resolveManagedRuntime(target, runtimeDirectory));
    } catch (error) {
      process.stderr.write(
        `openclaw: could not inspect the superseded node runtime at ${target}: ${error.message}\n`,
      );
      continue;
    }
    if (!advertisesRuntimeLease(packageRoot)) {
      process.stderr.write(
        `openclaw: keeping the node runtime at ${target}: its package predates runtime leases\n`,
      );
      continue;
    }
    const leases = readRuntimeLeases(releases, path.basename(resolved));
    if (!leases.certain || leases.live > 0) {
      continue;
    }
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (error) {
      process.stderr.write(
        `openclaw: could not remove the superseded node runtime at ${target}: ${error.message}\n`,
      );
    }
  }
}

function activateRuntime(currentPath, runtimeRoot) {
  const temporary = `${currentPath}.${process.pid}.next`;
  const previous = `${currentPath}.previous`;
  const currentTarget = realpathIfExists(currentPath);
  const previousTarget = realpathIfExists(previous);
  const retained = [runtimeRoot, currentTarget, previousTarget].filter(Boolean);
  // Only installs older than the generation this activation retires are candidates.
  const cutoffMtime = mtimeIfExists(currentTarget ?? previousTarget);
  const removePrevious = () => {
    try {
      unlinkSync(previous);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  };
  try {
    symlinkSync(runtimeRoot, temporary, process.platform === "win32" ? "junction" : "dir");
    try {
      fs.renameSync(temporary, currentPath);
    } catch (error) {
      if (
        !["EPERM", "EACCES", "EEXIST", "ENOTEMPTY"].includes(error.code) ||
        !lstatSync(currentPath, { throwIfNoEntry: false })?.isSymbolicLink()
      ) {
        throw error;
      }
      // Windows cannot replace a directory junction. Keep its timestamp and target recoverable.
      removePrevious();
      fs.renameSync(currentPath, previous);
      try {
        fs.renameSync(temporary, currentPath);
      } catch (publishError) {
        try {
          fs.renameSync(previous, currentPath);
        } catch (restoreError) {
          throw new AggregateError(
            [publishError, restoreError],
            `${publishError.message}; could not restore the previous selector at ${previous}: ${restoreError.message}`,
            { cause: restoreError },
          );
        }
        throw publishError;
      }
    }
    try {
      pruneReleasedRuntimes(path.dirname(currentPath), retained, cutoffMtime);
    } catch (error) {
      // The selector is committed; cleanup must not report a failed activation.
      process.stderr.write(
        `openclaw: could not clean up superseded node runtimes: ${error.message}\n`,
      );
    }
    try {
      removePrevious();
    } catch (error) {
      // The new selector is committed; a later activation can clean up the backup.
      process.stderr.write(
        `openclaw: could not remove the previous node selector: ${error.message}\n`,
      );
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") {
        process.stderr.write(
          `openclaw: could not remove the staged node selector at ${temporary}: ${error.message}\n`,
        );
      }
    }
  }
}

export const isNodeHostLauncherChild = () => process[CHILD_MARKER] === true;

export async function runNodeHostLauncher({ entryPath, packageRoot }) {
  if (process.argv[2] === RESUME_CHILD_ARGUMENT) {
    const deviceId = process.argv[3];
    const resumeIndex = process.argv.indexOf("--resume-device", 6);
    if (
      !deviceId ||
      process.argv[4] !== "node" ||
      process.argv[5] !== "run" ||
      resumeIndex < 0 ||
      process.argv[resumeIndex + 1] !== deviceId ||
      !process.send ||
      !process.connected
    ) {
      throw new Error("Saved node resume requires its connected process owner.");
    }
    process.argv.splice(2, 2);
    // The provider owns the uncommitted child through this private channel. A
    // killed launcher closes it even when this child has already detached.
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        process.off("message", onMessage);
        process.off("disconnect", onDisconnect);
      };
      /** @param {Error} error */
      const fail = (error) => {
        cleanup();
        reject(error);
      };
      const onDisconnect = () =>
        fail(new Error("Saved node resume owner disconnected before handoff."));
      const onMessage = (message) => {
        if (message?.type !== "openclaw.node.resume-commit" || message.deviceId !== deviceId) {
          return;
        }
        process.off("message", onMessage);
        process.send({ type: "openclaw.node.resume-committed", deviceId }, (error) => {
          if (error) {
            fail(error);
            return;
          }
          cleanup();
          resolve();
        });
      };
      process.on("message", onMessage);
      process.once("disconnect", onDisconnect);
      process.send({ type: "openclaw.node.resume-ready", deviceId }, (error) => {
        if (error) {
          fail(error);
        }
      });
    });
    if (process.connected) {
      process.disconnect();
    }
    return false;
  }
  const pipeChild = [PIPE_CHILD_ARGUMENT, MANAGED_PIPE_CHILD_ARGUMENT].includes(process.argv[2]);
  const managedChild = [MANAGED_CHILD_ARGUMENT, MANAGED_PIPE_CHILD_ARGUMENT].includes(
    process.argv[2],
  );
  if (process.argv[2] === CHILD_ARGUMENT || managedChild || pipeChild) {
    if (pipeChild) {
      if (!fstatSync(3).isSocket()) {
        throw new Error("The node launcher requires its private stream.");
      }
      process[CHANNEL_MARKER] = new LauncherMessageChannel(new Socket({ fd: 3 }));
    }
    const channel = process[CHANNEL_MARKER];
    if (!(channel?.connected || (process.send && process.connected))) {
      throw new Error("The private node launcher argument requires a supervisor connection.");
    }
    const managedStatePath = managedChild ? process.argv[3] : undefined;
    if (managedChild && (!managedStatePath || !path.isAbsolute(managedStatePath))) {
      throw new Error(
        "The private managed node launcher argument requires an absolute state database path.",
      );
    }
    process.argv.splice(2, managedChild ? 2 : 1);
    process[CHILD_MARKER] = true;
    if (managedStatePath) {
      process[MANAGED_STATE_MARKER] = managedStatePath;
    }
    (channel ?? process).once("disconnect", () => process.kill(process.pid, "SIGTERM"));
    (channel ?? process.channel)?.unref();
    return false;
  }
  if (isNodeHostLauncherChild()) {
    return false;
  }
  const invocation = parseInvocation(process.argv.slice(2), process.env);
  if (
    !invocation ||
    existsSync(path.join(packageRoot, "src", "entry.ts")) ||
    existsSync(path.join(packageRoot, ".git"))
  ) {
    return false;
  }
  const {
    resolveNodeHostLauncherStateDir,
    compareOpenClawReleaseVersions,
    resolveOpenClawStateSqlitePath,
    watchNodeHostParentStdin,
    holdPackageReleaseLease,
  } = await import(
    pathToFileURL(path.join(packageRoot, "dist", "node-host-launcher-bootstrap.js")).href
  );
  const stateDir = resolveNodeHostLauncherStateDir(process.argv, process.env);
  if (!stateDir) {
    return false;
  }
  const statePath = resolveOpenClawStateSqlitePath({
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
  });
  const compareVersions = (left, right) => {
    const compared = compareOpenClawReleaseVersions(left, right);
    if (compared === null) {
      throw new Error("The node runtime package has an invalid OpenClaw release version.");
    }
    return compared;
  };
  // The supervisor respawns from this release, so it keeps it until exit.
  holdPackageReleaseLease(packageRoot);
  const runtimeDirectory = path.join(stateDir, "node-runtime");
  const currentPath = path.join(runtimeDirectory, "current");
  let active = { entryPath, packageRoot, manifest: readPackage(packageRoot) };
  const assertCurrentVersionAdvances = (next) => {
    if (compareVersions(next.manifest.version, active.manifest.version) <= 0) {
      throw new Error("The selected node runtime must be newer than the running version.");
    }
    const current = resolveCurrentRuntime(runtimeDirectory);
    if (
      current &&
      compareVersions(current.manifest.version, active.manifest.version) > 0 &&
      compareVersions(next.manifest.version, current.manifest.version) <= 0
    ) {
      throw new Error("Another node already selected this runtime version or a newer one.");
    }
  };
  try {
    const managed = resolveCurrentRuntime(runtimeDirectory);
    // A normal operator update must be able to advance beyond a private runtime.
    if (managed && compareVersions(managed.manifest.version, active.manifest.version) >= 0) {
      active = managed;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      process.stderr.write(
        `openclaw: ignoring an invalid managed node runtime: ${error.message}\n`,
      );
    }
  }
  let restartArgs = process.argv.slice(2);
  let childExecArgv = process.execArgv;
  let childEnv = process.env;
  let pending;
  let lastAcceptedRestartAt;
  let releaseActivation;
  let stoppingSignal;
  let child;
  let lease;
  let shutdownTimer;
  const signals =
    process.platform === "win32"
      ? ["SIGTERM", "SIGINT", "SIGBREAK"]
      : ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
  const listeners = new Map();
  for (const signal of signals) {
    const listener = () => {
      stoppingSignal ??= signal;
      try {
        child?.kill(signal);
      } catch {
        // A child can finish between signal delivery and forwarding.
      }
      shutdownTimer ??= setTimeout(() => child?.kill("SIGKILL"), 30_000);
      shutdownTimer.unref();
    };
    process.on(signal, listener);
    listeners.set(signal, listener);
  }
  const stopWatchingParent = process.argv.includes("--parent-stdin")
    ? watchNodeHostParentStdin(() => listeners.get("SIGTERM")())
    : () => {};
  try {
    while (!stoppingSignal) {
      let candidate;
      if (pending) {
        try {
          const next = resolveManagedRuntime(
            pending.runtimeRoot,
            runtimeDirectory,
            pending.manifest.version,
          );
          assertCompatibleSchemas(active.manifest, next.manifest);
          assertCurrentVersionAdvances(next);
          candidate = next;
        } catch (error) {
          process.stderr.write(
            `openclaw: staged node runtime changed before restart: ${error.message}\n`,
          );
          pending = undefined;
          releaseActivation?.();
          releaseActivation = undefined;
        }
      }
      const selected = candidate ?? active;
      // Existing installed runtimes retain their Node IPC protocol. The selected
      // package explicitly advertises byte-pipe support, so mixed-version updates work.
      // Bun cannot yet read an inherited socket through net.Socket({ fd }).
      const pipeTransport =
        process.platform !== "win32" &&
        !process.versions.bun &&
        selected.manifest.openclaw?.nodeLauncherTransport === "byte-pipe-v1";
      const childArgument = pipeTransport ? PIPE_CHILD_ARGUMENT : CHILD_ARGUMENT;
      const managedArgument = pipeTransport ? MANAGED_PIPE_CHILD_ARGUMENT : MANAGED_CHILD_ARGUMENT;
      const childArguments = selected.runtimeRoot ? [managedArgument, statePath] : [childArgument];
      let ready = false;
      let candidateFailed = false;
      let bootstrap;
      let readyTimer;
      let readyKillTimer;
      if (selected.runtimeRoot) {
        if (lease) {
          // The previously selected generation is no longer supervised by this process.
          removeRuntimeLease(lease);
          lease = undefined;
        }
        try {
          lease = writeRuntimeLease(runtimeDirectory, selected.runtimeRoot);
        } catch (error) {
          // A sibling may reclaim this generation; running the node still wins.
          process.stderr.write(
            `openclaw: could not record the node runtime lease: ${error.message}\n`,
          );
        }
      }
      const result = await new Promise((resolve, reject) => {
        const childInvocation = resolveOpenClawCliInvocation({
          entryPath: selected.entryPath,
          execArgv: childExecArgv,
          args: [...childArguments, ...restartArgs],
        });
        child = spawn(childInvocation.command, childInvocation.args, {
          env: childEnv,
          stdio: ["inherit", "inherit", "inherit", pipeTransport ? "pipe" : "ipc"],
        });
        const messages = pipeTransport ? new LauncherMessageChannel(child.stdio[3]) : child;
        // EOF drains the stream independently of process exit. Sending a signal
        // on EOF can race a successful exit and replace its status with SIGTERM.
        if (candidate) {
          readyTimer = setTimeout(() => {
            candidateFailed = true;
            process.stderr.write(
              "openclaw: updated node did not reconnect within five minutes; restoring the previous runtime.\n",
            );
            child.kill("SIGTERM");
            readyKillTimer = setTimeout(() => child.kill("SIGKILL"), 30_000);
            readyKillTimer.unref();
          }, READY_TIMEOUT_MS);
          readyTimer.unref();
        }
        messages.on("message", (message) => {
          if (!message || typeof message !== "object") {
            return;
          }
          if (
            message.type === "openclaw.node.bootstrap" &&
            !ready &&
            !candidateFailed &&
            !stoppingSignal
          ) {
            if (
              Array.isArray(message.execArgv) &&
              message.execArgv.every((arg) => typeof arg === "string") &&
              message.env &&
              typeof message.env === "object" &&
              Object.values(message.env).every(
                (value) => typeof value === "string" || value === undefined,
              )
            ) {
              bootstrap = { execArgv: message.execArgv, env: message.env };
              messages.send({ type: "openclaw.node.bootstrap-result", ok: true }, () => {});
            }
            return;
          }
          if (message.type === "openclaw.node.restart-args") {
            if (
              Array.isArray(message.argv) &&
              message.argv.every((arg) => typeof arg === "string") &&
              message.argv[0] === "node" &&
              message.argv[1] === "run" &&
              parseInvocation(message.argv, process.env)
            ) {
              restartArgs = [...invocation.rootArgs, ...message.argv];
            }
            return;
          }
          if (
            message.type === "openclaw.node.ready" &&
            message.version === selected.manifest.version &&
            !ready &&
            !candidateFailed &&
            !stoppingSignal
          ) {
            clearTimeout(readyTimer);
            if (candidate) {
              try {
                activateRuntime(currentPath, candidate.runtimeRoot);
                process.stderr.write(
                  `openclaw: node auto-update activated ${candidate.manifest.version}\n`,
                );
              } catch (error) {
                process.stderr.write(
                  `openclaw: could not record the updated node runtime: ${error.message}. The connected candidate will keep running, but its selection was not persisted; the next launch may use the previous runtime.\n`,
                );
              }
              // Authenticated readiness already admits work; persistence failure cannot revoke it.
              active = candidate;
              pending = undefined;
              releaseActivation?.();
              releaseActivation = undefined;
            }
            ready = true;
            return;
          }
          if (message.type !== "openclaw.node.restart") {
            return;
          }
          let claimed;
          try {
            if (!ready || pending || stoppingSignal) {
              throw new Error("The node launcher is not ready for an update restart.");
            }
            if (typeof message.runtimeRoot !== "string" || typeof message.version !== "string") {
              throw new Error("The node restart request is missing its runtime identity.");
            }
            claimed = claimActivation(runtimeDirectory);
            assertRestartInterval(runtimeDirectory, lastAcceptedRestartAt);
            const next = resolveManagedRuntime(
              message.runtimeRoot,
              runtimeDirectory,
              message.version,
            );
            assertCompatibleSchemas(active.manifest, next.manifest);
            assertCurrentVersionAdvances(next);
            pending = next;
            releaseActivation = claimed;
            lastAcceptedRestartAt = performance.now();
            messages.send({ type: "openclaw.node.restart-result", ok: true }, () => {});
          } catch (error) {
            claimed?.();
            messages.send(
              { type: "openclaw.node.restart-result", ok: false, error: error.message },
              () => {},
            );
          }
        });
        child.on(
          "error",
          /** @param {Error} error */
          (error) => {
            if (child.pid === undefined) {
              reject(error);
            }
          },
        );
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(readyTimer);
      clearTimeout(readyKillTimer);
      if (stoppingSignal) {
        process.exitCode = result.code ?? 1;
        break;
      }
      if (bootstrap && result.code === 0 && !result.signal) {
        childExecArgv = bootstrap.execArgv;
        childEnv = bootstrap.env;
        continue;
      }
      if (candidate && !ready) {
        process.stderr.write(
          "openclaw: updated node failed to reconnect; restarting the previous runtime.\n",
        );
        pending = undefined;
        releaseActivation?.();
        releaseActivation = undefined;
        continue;
      }
      if (pending && result.code === 0 && !result.signal) {
        continue;
      }
      process.exitCode = result.code ?? 1;
      stoppingSignal = result.signal;
      break;
    }
  } finally {
    stopWatchingParent();
    clearTimeout(shutdownTimer);
    if (lease) {
      removeRuntimeLease(lease);
    }
    releaseActivation?.();
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
  }
  if (stoppingSignal && process.platform !== "win32") {
    process.kill(process.pid, stoppingSignal);
  }
  return true;
}
