import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";

export const DREAMS_FILENAMES = ["DREAMS.md", "dreams.md"] as const;
function isEmptyDreamsReadError(err: unknown, code: string | undefined): boolean {
  if (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "not-found" ||
    code === "not-file" ||
    code === "path-alias" ||
    code === "path-mismatch" ||
    code === "symlink"
  ) {
    return true;
  }
  return err instanceof Error && err.message === "path must be a regular file";
}

export async function readDreamsFile(dreamsPath: string, workspaceDir?: string): Promise<string> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.readDreams(dreamsPath);
  }
  try {
    return decodeUtf8Input(
      (await readRegularFile({ filePath: dreamsPath })).buffer,
      `DREAMS.md ${dreamsPath} (preserve the original and convert a copy to UTF-8 before retrying)`,
    );
  } catch (err) {
    if (isEmptyDreamsReadError(err, extractErrorCode(err))) {
      return "";
    }
    throw err;
  }
}
