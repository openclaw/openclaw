import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { holdsOpenDatabase } from "../../test/helpers/temp-dir.js";

export async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    if (!holdsOpenDatabase(dir)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}
