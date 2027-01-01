import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

function resolveCmdShell(): string {
  return process.env.ComSpec?.trim() || "cmd.exe";
}

export function buildNativeCommandLine(argv: readonly string[]): string {
  const [executable, ...args] = argv;
  if (!executable || executable.includes('"') || argv.some((value) => value.includes("\0"))) {
    throw new Error("MXC requires a valid executable name and arguments without NUL.");
  }
  const parts = [`"${executable}"`];
  for (const arg of args) {
    const escaped = arg.replace(/\\+|"/gu, (run, offset: number) => {
      if (run === '"') {
        return '\\"';
      }
      const next = arg[offset + run.length];
      return next === undefined || next === '"' ? run.repeat(2) : run;
    });
    parts.push(`"${escaped}"`);
  }
  return parts.join(" ");
}

export function buildCommandLine(commandScript: string, args: readonly string[]): string {
  const shell = resolveCmdShell();
  if (args.length === 0) {
    return `${shell} /d /s /c "${commandScript}"`;
  }
  const escapedArgs = args.map(cmdArgumentEscape).join(" ");
  return `${shell} /d /s /c "${cmdArgumentEscape(commandScript)} ${escapedArgs}"`;
}

function cmdArgumentEscape(value: string): string {
  return `"${value.replaceAll("^", "^^").replaceAll("%", "%%").replaceAll(`"`, `""`)}"`;
}

export function createWindowsCommandBridge(params: {
  args: readonly string[] | undefined;
  script: string;
  tempDir: string;
}): { command: string; cleanup: () => void } {
  if (!params.args || params.args.length === 0) {
    return { command: params.script, cleanup: () => {} };
  }

  const bridgeDir = mkdtempSync(path.join(params.tempDir, ".openclaw-mxc-cmd-"));
  const commandFile = path.join(bridgeDir, `${randomBytes(8).toString("hex")}.cmd`);
  try {
    writeFileSync(commandFile, `@echo off\r\n${params.script}`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    rmSync(bridgeDir, { force: true, recursive: true });
    throw err;
  }
  return {
    command: commandFile,
    cleanup: () => rmSync(bridgeDir, { force: true, recursive: true }),
  };
}
