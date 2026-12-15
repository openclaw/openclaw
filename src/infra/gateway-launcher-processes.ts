import fs from "node:fs/promises";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { readProcessCommand } from "@openclaw/proc-safe/inspect";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { stateDirectoryEnvironmentKeys } from "../config/state-dir.js";
import { isNodeRuntime, resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { resolveEntryInstallRoot } from "../entry.compile-cache.js";
import { readDarwinProcessCommand } from "../process/supervisor/darwin-process-command.js";
import { readProcessGroupMembers } from "../process/supervisor/service-child-group-ownership.js";
import { parseWindowsNativeCommandLine } from "../process/windows-command-line.js";
import {
  getFileLockProcessStartTime,
  isPidDefinitelyDead,
  readLinuxProcessStat,
} from "../shared/pid-alive.js";
import { resolveLegacyGatewayLockPath } from "./gateway-lock-legacy.js";
import { readActiveGatewayLockIdentity } from "./gateway-lock.js";
import { readProcessWorkingDirectories } from "./gateway-process-argv.js";
import {
  isGitReleaseForwardingPackage,
  readGitReleaseForwardingLauncher,
} from "./git-release-paths.js";
import { realpathOrResolve } from "./path-existence.js";
import { readWindowsProcessCensus } from "./windows-process-census.js";

function* gatewayCommands(timeoutMs: number) {
  if (process.platform === "win32") {
    for (const row of readWindowsProcessCensus(timeoutMs)) {
      const { pid, parentPid, commandLine, cwd, foreignOwner } = row;
      const argv = commandLine && parseWindowsNativeCommandLine(commandLine);
      if (argv && argv.includes("gateway")) {
        yield { pid, parentPid, argv, cwd, foreignOwner };
      }
    }
    return;
  }
  for (const { pid, command } of readProcessGroupMembers(timeoutMs, {
    readDarwinCommand: (processId, owner) =>
      readDarwinProcessCommand(processId, owner, { serviceMarker: false }),
  })) {
    if (command && "argv" in command && command.argv.includes("gateway")) {
      const foreignOwner =
        command.owner === "different" ||
        (command.uid !== undefined && command.uid !== process.getuid?.());
      yield { pid, parentPid: command.ppid, argv: command.argv, cwd: undefined, foreignOwner };
    }
  }
}

const environmentKeys = [...stateDirectoryEnvironmentKeys, "OPENCLAW_CONFIG_PATH"];

async function launcherScope(pid: number, fallback: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  try {
    if (process.platform !== "linux") {
      return { ...readProcessCommand(pid, { environmentKeys })?.environment };
    }
    const scope: NodeJS.ProcessEnv = {};
    const entries = await fs.readFile(`/proc/${pid}/environ`, "utf8");
    for (const entry of entries.split("\0")) {
      const separator = entry.indexOf("=");
      const key = entry.slice(0, separator);
      if (separator > 0 && environmentKeys.includes(key)) {
        scope[key] = entry.slice(separator + 1);
      }
    }
    return scope;
  } catch {
    return { ...fallback };
  }
}

async function servingGateway(env: NodeJS.ProcessEnv) {
  const owner =
    (await readActiveGatewayLockIdentity({ env })) ??
    (await readActiveGatewayLockIdentity({
      env,
      lockDir: path.dirname(resolveLegacyGatewayLockPath(env)),
    }));
  if (owner?.startTime === undefined) {
    return undefined;
  }
  const parent =
    process.platform === "linux"
      ? readLinuxProcessStat(owner.pid)?.parentPid
      : readProcessIdentity(owner.pid)?.parentPid;
  return getFileLockProcessStartTime(owner.pid, env) === owner.startTime
    ? { pid: owner.pid, start: owner.startTime, parent }
    : undefined;
}

export async function captureGatewayLauncherProcesses(
  launcher: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const canonical = await fs.realpath(launcher);
  const processes = [];
  const commands = [...gatewayCommands(timeoutMs)];
  const gateway = path.join(path.dirname(canonical), "openclaw", "dist", "index.js");
  for (const { pid, argv, cwd, foreignOwner } of commands) {
    const { position } = resolveRuntimeScriptPosition(argv);
    const index = typeof position === "number" ? position : resolveServiceEntrypointIndex(argv);
    if (pid === process.pid || index === undefined) {
      continue;
    }
    if (isNodeRuntime(argv[0] ?? "") && argv.slice(1, index).includes("--watch")) {
      continue;
    }
    const entry = argv[index]!;
    const directory = path.isAbsolute(entry)
      ? ""
      : (cwd ?? readProcessWorkingDirectories([pid]).get(pid));
    if (directory === undefined && foreignOwner) {
      continue;
    }
    const script =
      directory === undefined ? entry : await realpathOrResolve(path.resolve(directory, entry));
    if (script !== canonical) {
      const name = path.basename(script);
      if (!/^(?:openclaw(?:-launcher)?(?:\.mjs)?|(?:entry|index)\.(?:m?js|ts))$/iu.test(name)) {
        continue;
      }
      if (directory === undefined) {
        throw new Error("Could not resolve the running Gateway command.");
      }
      const root = resolveEntryInstallRoot(script);
      const forwarded = readGitReleaseForwardingLauncher(root);
      if (
        !(forwarded && (await realpathOrResolve(forwarded)) === canonical) &&
        !isGitReleaseForwardingPackage(root, path.dirname(launcher))
      ) {
        continue;
      }
    }
    const start = getFileLockProcessStartTime(pid, env);
    const selection = parseCliProfileArgs(["node", ...argv.slice(index)]);
    const child = commands.find(
      (row) => row.parentPid === pid && !row.foreignOwner && row.argv.includes(gateway),
    );
    const scope = foreignOwner ? { ...env } : await launcherScope(child?.pid ?? pid, env);
    let base = directory || cwd;
    for (const key of [
      "HOME",
      "USERPROFILE",
      "OPENCLAW_HOME",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
    ]) {
      const value =
        key === "OPENCLAW_STATE_DIR" || key === "OPENCLAW_CONFIG_PATH"
          ? scope[key]?.trim()
          : normalizeHomeDirValue(scope[key]);
      if (value && !path.isAbsolute(value) && !/^~(?:[\\/]|$)/u.test(value)) {
        base ??= readProcessWorkingDirectories([pid]).get(pid);
        if (base) {
          scope[key] = path.resolve(base, value);
        }
      }
    }
    if (selection.ok && selection.profile) {
      applyCliProfileEnv({ profile: selection.profile, env: scope });
    }
    processes.push({
      pid,
      async state(): Promise<"exited" | "serving" | "unverified"> {
        const owner = await servingGateway(scope);
        const current = getFileLockProcessStartTime(pid, scope);
        if (isPidDefinitelyDead(pid) || (start !== null && current !== null && start !== current)) {
          return "exited";
        }
        if (
          owner &&
          start !== null &&
          start === current &&
          ((pid === owner.pid && start === owner.start) ||
            (pid === owner.parent && start <= owner.start))
        ) {
          return "serving";
        }
        return "unverified";
      },
    });
  }
  return processes;
}
