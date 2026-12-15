import fs from "node:fs";
import path from "node:path";
import { tryProcessCwd } from "./safe-cwd.js";

function normalizePathCandidate(candidate: string | undefined, cwd: string): string | undefined {
  if (!candidate) {
    return undefined;
  }

  const resolved = path.resolve(cwd, candidate);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function isMainModule({
  currentFile,
  argv = process.argv,
  env = process.env,
  wrapperEntryPairs = [],
}: {
  currentFile: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  wrapperEntryPairs?: Array<{
    wrapperBasename: string;
    entryBasename: string;
  }>;
}): boolean {
  const resolvedCwd = tryProcessCwd() ?? path.dirname(currentFile);
  const normalizedCurrent = normalizePathCandidate(currentFile, resolvedCwd);
  const normalizedArgv1 = normalizePathCandidate(argv[1], resolvedCwd);

  if (normalizedCurrent && normalizedArgv1 && normalizedCurrent === normalizedArgv1) {
    return true;
  }

  const normalizedPmExecPath = normalizePathCandidate(env.pm_exec_path, resolvedCwd);
  if (normalizedCurrent && normalizedPmExecPath && normalizedCurrent === normalizedPmExecPath) {
    return true;
  }

  if (normalizedCurrent && normalizedArgv1 && wrapperEntryPairs.length > 0) {
    const currentBase = path.basename(normalizedCurrent);
    const argvBase = path.basename(normalizedArgv1);
    return wrapperEntryPairs.some(
      ({ wrapperBasename, entryBasename }) =>
        currentBase === entryBasename && argvBase === wrapperBasename,
    );
  }

  return false;
}
