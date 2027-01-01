import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function isWindowsNodePlatform(platform?: string | null): boolean {
  return normalizeLowercaseStringOrEmpty((platform ?? "").trim()).startsWith("win");
}

export function buildNodeShellCommand(command: string, platform?: string | null) {
  const normalized = normalizeLowercaseStringOrEmpty((platform ?? "").trim());
  if (isWindowsNodePlatform(platform)) {
    return ["cmd.exe", "/d", "/s", "/c", command];
  }
  if (normalized === "darwin" || normalized.startsWith("macos")) {
    return ["/bin/sh", "-c", command];
  }
  return ["/bin/sh", "-lc", command];
}

export function resolveNodePrepareCommand(
  command: unknown,
  rawCommand: unknown,
  bindApproval: boolean,
): unknown {
  if (
    bindApproval &&
    process.platform !== "win32" &&
    Array.isArray(command) &&
    command.length === 3 &&
    command[0] === "/bin/sh" &&
    (command[1] === "-lc" || command[1] === "-c") &&
    typeof rawCommand === "string" &&
    command[2] === rawCommand &&
    /^\/[A-Za-z0-9_./+-]+$/u.test(rawCommand)
  ) {
    return [rawCommand];
  }
  return command;
}

type ShellCommandLaunch = {
  argv: string[];
  windowsVerbatimArguments?: true;
};

export function resolveShellCommandLaunch(argv: string[]): ShellCommandLaunch {
  if (process.platform !== "win32" || argv.length !== 5) {
    return { argv };
  }
  const [shell, noAutoRun, stripQuotes, runAndExit, command] = argv;
  if (
    shell === undefined ||
    command === undefined ||
    path.win32.basename(shell).toLowerCase() !== "cmd.exe" ||
    noAutoRun !== "/d" ||
    stripQuotes !== "/s" ||
    runAndExit !== "/c"
  ) {
    return { argv };
  }
  return {
    argv: [shell, noAutoRun, stripQuotes, runAndExit, `"${command}"`],
    windowsVerbatimArguments: true,
  };
}
