import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  createOwnedStdioProcess,
  isOwnedStdioTreeRetired,
  isPidDefinitelyDead,
  runUtf8CommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import { waitForAbortSignal } from "openclaw/plugin-sdk/runtime-env";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { ownedDirectory } from "./native-policy.js";

export const agyGenerationPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class AgyEnrollmentBusyError extends AgentHarnessPreflightError {
  constructor() {
    super("This managed Antigravity enrollment already has an active turn.");
  }
}

const activeProfiles = new Map<string, Promise<void>>();

export function managedAgyProfile(agentId: string, generation: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(agentId) || !agyGenerationPattern.test(generation)) {
    throw new Error("Invalid managed Antigravity enrollment identity.");
  }
  return join(resolveStateDir(), "antigravity-native", "profiles", agentId, generation);
}

export async function acquireAgyProfile(profile: string, wait: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  let current = activeProfiles.get(profile);
  while (current) {
    if (!wait) {
      throw new AgyEnrollmentBusyError();
    }
    await waitForAbortSignal(signal, current);
    signal.throwIfAborted();
    current = activeProfiles.get(profile);
  }
  const lease = createDeferred();
  activeProfiles.set(profile, lease.promise);
  return () => {
    if (activeProfiles.get(profile) === lease.promise) {
      activeProfiles.delete(profile);
    }
    lease.resolve();
  };
}

const attemptOwnerFile = ".openclaw-launch-owner";

function removeAgyAttempt(attempt: string) {
  // Windows can briefly hold a native temporary file after the CLI has exited.
  return rm(attempt, {
    recursive: true,
    force: true,
    ...(process.platform === "win32" ? { maxRetries: 4, retryDelay: 100 } : {}),
  });
}

async function reclaimAbandonedAgyAttempts(profile: string) {
  const entries = await ownedDirectory(profile)
    .then(() => readdir(profile, { withFileTypes: true }))
    .catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^launch-[A-Za-z0-9]{6}$/u.test(entry.name)) {
      continue;
    }
    const attempt = join(profile, entry.name);
    try {
      await ownedDirectory(attempt);
      const file = join(attempt, attemptOwnerFile);
      const info = await lstat(file);
      if (!info.isFile() || info.size > 1024) {
        continue;
      }
      const owner: unknown = JSON.parse(await readFile(file, "utf8"));
      if (
        owner &&
        typeof owner === "object" &&
        "pid" in owner &&
        typeof owner.pid === "number" &&
        Number.isSafeInteger(owner.pid) &&
        owner.pid > 0 &&
        isPidDefinitelyDead(owner.pid) &&
        "tree" in owner &&
        (await isOwnedStdioTreeRetired(owner.tree))
      ) {
        await removeAgyAttempt(attempt);
      }
    } catch {
      // Legacy, partial, inaccessible and unsettled attempts remain untouched.
    }
  }
}

export async function reclaimAbandonedAgyLaunches(signal: AbortSignal) {
  const root = join(resolveStateDir(), "antigravity-native", "profiles");
  const agents = await ownedDirectory(root)
    .then(() => readdir(root, { withFileTypes: true }))
    .catch(() => []);
  for (const agent of agents) {
    signal.throwIfAborted();
    if (!agent.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(agent.name)) {
      continue;
    }
    const agentDir = join(root, agent.name);
    const generations = await ownedDirectory(agentDir)
      .then(() => readdir(agentDir, { withFileTypes: true }))
      .catch(() => []);
    for (const generation of generations) {
      signal.throwIfAborted();
      if (generation.isDirectory() && agyGenerationPattern.test(generation.name)) {
        await reclaimAbandonedAgyAttempts(join(agentDir, generation.name));
      }
    }
  }
}

export async function prepareAgyLaunch(profile: string, fileTokenStorage?: true) {
  const home = join(profile, "home");
  const info = await lstat(home);
  if (
    !info.isDirectory() ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  ) {
    throw new Error("The managed Antigravity home is unsafe or unavailable.");
  }
  await reclaimAbandonedAgyAttempts(profile);
  const attempt = await mkdtemp(join(profile, "launch-"));
  const cwd = join(attempt, "workspace");
  const tmp = join(attempt, "tmp");
  try {
    await Promise.all([mkdir(cwd, { mode: 0o700 }), mkdir(tmp, { mode: 0o700 })]);
  } catch (error) {
    await removeAgyAttempt(attempt);
    throw error;
  }
  return {
    attempt,
    cwd,
    home,
    tmp,
    fileTokenStorage: process.platform === "darwin" && fileTokenStorage === true,
    [Symbol.asyncDispose]: () => removeAgyAttempt(attempt),
  };
}

type AgyLaunch = Awaited<ReturnType<typeof prepareAgyLaunch>>;

export async function startAgyProcess(
  args: readonly string[],
  launch: AgyLaunch,
  signal: AbortSignal,
  assertCurrent: () => void,
  options?: { requirePersonalSetupVersion?: true },
) {
  const windows = process.platform === "win32";
  const executable = windows ? "agy.exe" : "agy";
  const installed = windows
    ? process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "agy", "bin", executable)
    : join(homedir(), ".local", "bin", executable);
  let command = executable;
  if (installed) {
    try {
      if ((await lstat(installed)).isFile()) {
        command = installed;
      }
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(windows ? ";" : ":"),
    HOME: launch.home,
    USERPROFILE: launch.home,
    LOCALAPPDATA: join(launch.home, "AppData", "Local"),
    APPDATA: join(launch.home, "AppData", "Roaming"),
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    TMPDIR: launch.tmp,
    TMP: launch.tmp,
    TEMP: launch.tmp,
    OPENCLAW_AGY_HOOK_DIR: launch.attempt,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...(launch.fileTokenStorage && { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }),
  };
  if (launch.fileTokenStorage || options?.requirePersonalSetupVersion) {
    assertCurrent();
    // Older versions may ignore the storage setting and call Keychain during OAuth.
    const result = await runUtf8CommandWithTimeout([command, "--version"], {
      cwd: launch.cwd,
      baseEnv: env,
      signal,
      timeoutMs: 5_000,
      maxOutputBytes: 1_024,
      terminateOnOutputLimit: true,
      killProcessTree: true,
    });
    signal.throwIfAborted();
    const minimum = "1.5.27";
    const installedVersion = /^\d+\.\d+\.\d+$/u.exec(result.stdout.trim())?.[0];
    if (
      result.termination !== "exit" ||
      result.code !== 0 ||
      result.outputLimitExceeded ||
      !installedVersion ||
      installedVersion.localeCompare(minimum, "en", { numeric: true }) < 0
    ) {
      throw new AgentHarnessPreflightError(
        `Use Antigravity CLI ${minimum} or later on the Gateway computer for this personal sign-in.`,
      );
    }
  }
  const native = await createOwnedStdioProcess({
    argv: [command, ...args],
    cwd: launch.cwd,
    env,
    exactEnv: true,
    terminateOnHostLoss: true,
    stdoutConsumption: "awaited",
    abortSignal: signal,
    assertCurrent,
  });
  if (native.treeScope) {
    try {
      await writeFile(
        join(launch.attempt, attemptOwnerFile),
        JSON.stringify({ pid: process.pid, tree: native.treeScope }),
        { flag: "wx", mode: 0o600 },
      );
    } catch {
      // The live disposer still owns this attempt. Crash recovery will retain it
      // if the ownership record did not make it to disk.
    }
  }
  return native;
}
