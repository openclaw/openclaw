import fs from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";
import { hasErrnoCode } from "./errno.js";

export class RetiredStateFormatError extends Error {
  override name = "RetiredStateFormatError";
}

export function createRetiredStateInspectionError(
  filePath: string,
  cause: unknown,
): RetiredStateFormatError {
  return new RetiredStateFormatError(
    `Cannot inspect potentially retired state at ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}. ` +
      "The files were left unchanged. Correct the source path or restore access, then retry the upgrade.",
    { cause },
  );
}

export function listExistingRetiredStateFiles(paths: readonly string[]): string[] {
  return paths.filter((filePath) => {
    try {
      fs.lstatSync(filePath);
      return true;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return false;
      }
      throw createRetiredStateInspectionError(filePath, error);
    }
  });
}

export function assertNoRetiredStateFiles(label: string, paths: readonly string[]): void {
  const existing = listExistingRetiredStateFiles(paths);
  if (existing.length === 0) {
    return;
  }
  throw new RetiredStateFormatError(
    `${label}: retired files whose last writer predates July 1, 2026: ${existing.join(", ")}. ` +
      `The files were left unchanged. Run "${formatCliCommand("openclaw doctor --fix")}" to migrate or archive them, then retry.`,
  );
}
