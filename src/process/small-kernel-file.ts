import { readFile } from "node:fs";
import { open } from "node:fs/promises";
import { parseNodeReleaseVersion } from "../../node-version.mjs";
import { hasErrnoCode } from "../infra/errno.js";

const nodeVersion = parseNodeReleaseVersion(process.versions.node);
export const supportsKernelReadBuffer =
  !process.versions.bun &&
  nodeVersion &&
  ((nodeVersion.major === 24 && nodeVersion.minor >= 19) ||
    (nodeVersion.major === 26 && nodeVersion.minor >= 4 && nodeVersion.minor < 8));

export async function readSmallKernelFile(
  file: string,
  scratch = Buffer.allocUnsafe(4096),
): Promise<Buffer> {
  if (supportsKernelReadBuffer) {
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        readFile(file, { buffer: scratch }, (error, content) => {
          if (error) {
            reject(error);
          } else {
            resolve(content);
          }
        });
      });
    } catch (error) {
      if (!hasErrnoCode(error, "ERR_INVALID_ARG_VALUE")) {
        throw error;
      }
    }
  }
  const handle = await open(file, "r");
  try {
    let buffer = scratch;
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) {
        return buffer.subarray(0, offset);
      }
      offset += bytesRead;
      if (offset === buffer.length) {
        const larger = Buffer.allocUnsafe(2 * buffer.length);
        buffer.copy(larger);
        buffer = larger;
      }
    }
  } finally {
    await handle.close();
  }
}
