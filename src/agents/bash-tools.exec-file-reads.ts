import path from "node:path";
import {
  findShellCommandFileReads,
  type ShellSyntax,
} from "../infra/command-explainer/file-reads.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { recordToolFileRead } from "./tool-skill-use-scope.js";

function resolveReadPath(cwd: string, filePath: string, syntax: ShellSyntax): string | undefined {
  if (syntax === "powershell") {
    return path.win32.resolve(cwd, filePath);
  }
  if (cwd.startsWith("node://")) {
    if (syntax === "cmd" && path.win32.isAbsolute(filePath)) {
      return undefined;
    }
    const relative = syntax === "cmd" ? filePath.replaceAll("\\", "/") : filePath;
    if (path.posix.isAbsolute(relative)) {
      return relative;
    }
    return `${cwd.replace(/\/+$/, "")}/${path.posix.normalize(relative)}`;
  }
  return path.posix.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
}

export async function reportExecFileReads(
  command: string,
  details: ExecToolDetails,
  cwd: string | undefined,
  syntax: ShellSyntax = "posix",
): Promise<void> {
  if (!cwd || details.status !== "completed" || details.exitCode !== 0) {
    return;
  }
  for (const filePath of await findShellCommandFileReads(command, syntax)) {
    const readPath = resolveReadPath(cwd, filePath, syntax);
    if (readPath) {
      recordToolFileRead(readPath);
    }
  }
}
