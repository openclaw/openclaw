import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { publishFileExclusive } from "../infra/directory-durability.js";
import { statIfExists } from "../infra/path-existence.js";
import { writeSiblingTempFile } from "../infra/sibling-temp-file.js";

const DEFAULT_CLI_OUTPUT_TEMP_PREFIX = ".openclaw-media-output";

/** Publish a CLI-owned file only after its sibling temp write completes. */
export async function publishOutputFileAtomically<T>(params: {
  filePath: string;
  writeTemp: (tempPath: string) => Promise<T>;
  tempPrefix?: string;
  durable?: boolean;
  noClobber?: boolean;
}): Promise<T> {
  const dir = path.dirname(params.filePath);
  await fs.mkdir(dir, { recursive: true });
  if (params.noClobber) {
    const tempPath = path.join(
      dir,
      `${params.tempPrefix ?? DEFAULT_CLI_OUTPUT_TEMP_PREFIX}-${process.pid}-${crypto.randomUUID()}.tmp`,
    );
    try {
      const result = await params.writeTemp(tempPath);
      const sourceIdentity = await fs.lstat(tempPath, { bigint: true });
      await publishFileExclusive({
        sourcePath: tempPath,
        targetPath: params.filePath,
        expectedSourceIdentity: sourceIdentity,
        strategy: "link-or-copy",
      });
      return result;
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }
  const stat = await statIfExists(params.filePath);
  const mode = stat === undefined ? undefined : stat.mode & 0o7777;
  // Keep prior destination bytes and the existing directory mode untouched until completion.
  const { result } = await writeSiblingTempFile({
    dir,
    chmodDir: false,
    tempPrefix: params.tempPrefix ?? DEFAULT_CLI_OUTPUT_TEMP_PREFIX,
    ...(mode === undefined ? {} : { mode }),
    ...(params.durable ? { syncTempFile: true, syncParentDir: true } : {}),
    writeTemp: params.writeTemp,
    resolveFinalPath: () => params.filePath,
  });
  return result;
}
