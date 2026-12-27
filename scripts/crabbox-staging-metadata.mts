import { closeSync, constants, fstatSync, openSync, readSync, type BigIntStats } from "node:fs";

export const receiptName = "staging.json";
export const headerLimit = 32 * 1024;

export function writerClosureName(generation: string) {
  return "writers-" + generation + ".closed";
}

export function readBounded(path: string, limit: number, observe?: (stat: BigIntStats) => void) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) {
      throw new Error("staging metadata is not a bounded regular file");
    }
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) {
        throw new Error("staging metadata became shorter while reading");
      }
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error("staging metadata changed while reading");
    }
    observe?.(before);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
