import path from "node:path";
import { createAgentRegistry } from "acpx/agent-registry";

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

// A saved native launch can point to a later PATH entry after a CLI install.
export function isInstalledAgyCommand(command: readonly string[]): boolean {
  const [cli, subcommand] = command;
  if (!cli || command.length !== 2 || subcommand !== "acp") {
    return false;
  }
  const current = resolveNativeCliLaunch("antigravity");
  if (current?.argv[0] === cli) {
    return true;
  }
  const windows = process.platform === "win32";
  const comparable = (value: string) => (windows ? value.toLowerCase() : value);
  const filename = comparable(path.basename(cli));
  if (
    !path.isAbsolute(cli) ||
    (filename !== "agy" && !(windows && filename === "agy.exe")) ||
    !process.env.PATH?.split(path.delimiter).some((entry) => {
      const directory = windows ? entry.trim().replace(/^"|"$/g, "") : entry;
      return directory && comparable(path.resolve(directory)) === comparable(path.dirname(cli));
    })
  ) {
    return false;
  }
  const launch = createAgentRegistry({
    overrides: { antigravity: [cli, subcommand] },
  }).inspect("antigravity")?.launch;
  return launch?.kind === "installed";
}
