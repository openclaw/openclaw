import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";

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

export async function readDreamsFile(dreamsPath: string): Promise<string> {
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
