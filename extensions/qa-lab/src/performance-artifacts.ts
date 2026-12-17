import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

export async function compressQaPerformanceTraces(directory: string) {
  for (const name of await fs.readdir(directory)) {
    if (!/^trace-\d+\.json$/u.test(name)) {
      continue;
    }
    const source = path.join(directory, name);
    const compressed = `${source}.gz`;
    await pipeline(
      createReadStream(source),
      createGzip({ level: 9 }),
      createWriteStream(`${compressed}.partial`, { flags: "wx", mode: 0o600 }),
    );
    await fs.rename(`${compressed}.partial`, compressed);
    await fs.rm(source);
  }
}
