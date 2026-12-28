import path from "node:path";
import { createAgentRegistry, resolveAgentArgv } from "acpx/agent-registry";

type NativeCliLaunch = {
  argv: readonly string[];
  signInArgs: readonly string[];
  updateArgs: readonly string[];
};

const NATIVE_CLI_LAUNCHES: Readonly<Record<string, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"], updateArgs: ["update"] },
};

type ResolvedNativeCliLaunch = {
  argv: string[];
  signInCommand: string[];
  updateCommand: string[];
};

export function resolveNativeCliLaunch(agentId: string): ResolvedNativeCliLaunch | undefined {
  const launch = Object.hasOwn(NATIVE_CLI_LAUNCHES, agentId) ? NATIVE_CLI_LAUNCHES[agentId] : null;
  if (!launch) {
    return undefined;
  }
  const inspected = createAgentRegistry({ overrides: { [agentId]: [...launch.argv] } }).inspect(
    agentId,
  )?.launch;
  if (inspected?.kind !== "installed") {
    return undefined;
  }
  const [cli = ""] = inspected.argv;
  return {
    argv: inspected.argv,
    signInCommand: [...inspected.argv, ...launch.signInArgs],
    updateCommand: [cli, ...launch.updateArgs],
  };
}

export function withNativeCliLaunches(
  configured: Readonly<Record<string, string | string[]>>,
): Record<string, string | string[]> {
  const overrides: Record<string, string | string[]> = {};
  for (const agentId of Object.keys(NATIVE_CLI_LAUNCHES)) {
    const launch = Object.hasOwn(configured, agentId) ? undefined : resolveNativeCliLaunch(agentId);
    if (launch) {
      overrides[agentId] = launch.argv;
    }
  }
  return { ...overrides, ...configured };
}

function installedOnPath(command: string[]): boolean {
  const [executable] = command;
  if (!executable || !path.isAbsolute(executable)) {
    return false;
  }
  const windows = process.platform === "win32";
  const comparable = (value: string) => (windows ? value.toLowerCase() : value);
  if (
    !(process.env.PATH ?? "").split(path.delimiter).some((entry) => {
      const directory = windows ? entry.trim() : entry;
      return (
        (!windows || directory.length > 0) &&
        comparable(path.resolve(directory)) === comparable(path.dirname(executable))
      );
    })
  ) {
    return false;
  }
  const launch = createAgentRegistry({ overrides: { antigravity: command } }).inspect(
    "antigravity",
  )?.launch;
  return launch?.kind === "installed";
}

// Match the stock command, but allow a later PATH entry to satisfy it.
export function isInstalledAgyCommand(command: readonly string[]): boolean {
  const [cli, subcommand] = command;
  if (!cli || command.length !== 2 || subcommand !== "acp") {
    return false;
  }
  if (resolveNativeCliLaunch("antigravity")?.argv[0] === cli) {
    return true;
  }
  const filename = path.basename(cli);
  const matchesName =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((extension) => extension.trim().toLowerCase())
          .filter(Boolean)
          .some((extension) => filename.toLowerCase() === `agy${extension}`)
      : filename === "agy";
  return matchesName && installedOnPath([cli, subcommand]);
}

export function isInstalledAntigravityStandaloneCommand(command: string[]): boolean {
  const [executable] = command;
  const stock = resolveAgentArgv("antigravity");
  if (!executable || !stock || command.length !== stock.length) {
    return false;
  }
  const filename = path.basename(executable);
  const executableMatches =
    process.platform === "win32" ? filename.toLowerCase() === stock[0] : filename === stock[0];
  return (
    executableMatches &&
    stock.slice(1).every((arg, index) => arg === command[index + 1]) &&
    installedOnPath(command)
  );
}
