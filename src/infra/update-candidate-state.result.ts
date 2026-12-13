import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { root } from "@openclaw/fs-safe";

export const UPDATE_STATE_STDOUT_BYTES = 1024 * 1024;
const RESULT_FILE_RECEIPT = '"openclaw-update-state-result-file-v1"';

export function createUpdateStateResultPath(stagingRoot: string): string {
  return path.join(stagingRoot, `inspection-result-${randomUUID()}.json`);
}

/** Opt-in keeps current workers compatible with installed drivers that require stdout JSON. */
export async function writeUpdateStateResult(
  value: unknown,
  resultPath?: string,
  verifiedDatabases?: Record<string, string>,
): Promise<void> {
  if (verifiedDatabases) {
    const reply = JSON.stringify(Object.assign({ verifiedDatabases }, value));
    if (Buffer.byteLength(reply) <= UPDATE_STATE_STDOUT_BYTES) {
      process.stdout.write(reply);
      return;
    }
    // Keep the required large result, not optional carry-over digests, in the staging file.
  }
  const json = JSON.stringify(value);
  if (!resultPath) {
    process.stdout.write(json);
    return;
  }
  // Discovery and backup receipts can outgrow stdout, just like retained-runtime file lists.
  await fs.writeFile(resultPath, json, { mode: 0o600, flag: "wx" });
  process.stdout.write(RESULT_FILE_RECEIPT);
}

/** Call only after successful process settlement; the staging owner retains uncertain writes. */
export async function readUpdateStateResult(stdout: string, resultPath: string): Promise<string> {
  if (stdout !== RESULT_FILE_RECEIPT) {
    // Published workers predating this request option still return their JSON on stdout.
    return stdout;
  }
  try {
    const directory = await root(path.dirname(resultPath), {
      symlinks: "reject",
      hardlinks: "reject",
    });
    return await directory.readText(path.basename(resultPath), { maxBytes: 128 * 1024 * 1024 });
  } finally {
    await fs.rm(resultPath, { force: true });
  }
}
