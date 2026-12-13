import { DEFAULT_SECRET_FILE_MAX_BYTES, readSecretFileSync } from "../infra/secret-file.js";

export function readSecretFromFile(filePath: string, label: string): string {
  return readSecretFileSync(filePath, label, {
    maxBytes: DEFAULT_SECRET_FILE_MAX_BYTES,
    rejectSymlink: true,
  });
}
