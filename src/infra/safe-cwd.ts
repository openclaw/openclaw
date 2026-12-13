import path from "node:path";

export function tryProcessCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

export function formatCwdRelativePathOrAbsolute(
  targetPath: string,
  samePathFallback: string,
): string {
  const cwd = tryProcessCwd();
  return cwd ? path.relative(cwd, targetPath) || samePathFallback : targetPath;
}
