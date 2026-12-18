import fs from "node:fs/promises";
import path from "node:path";
import { pathScope, root } from "openclaw/plugin-sdk/security-runtime";

async function resolveSystemDirectoryAlias(dirPath: string): Promise<string> {
  for (const aliasRoot of ["/tmp", "/var"]) {
    if (dirPath !== aliasRoot && !dirPath.startsWith(`${aliasRoot}${path.sep}`)) {
      continue;
    }
    try {
      const stat = await fs.lstat(aliasRoot);
      if (!stat.isSymbolicLink()) {
        return dirPath;
      }
      return path.join(await fs.realpath(aliasRoot), path.relative(aliasRoot, dirPath));
    } catch {
      return dirPath;
    }
  }
  return dirPath;
}

export async function ensureOutputDirectory(dirPath: string): Promise<void> {
  const target = await resolveSystemDirectoryAlias(path.resolve(dirPath));
  const filesystemRoot = path.parse(target).root;
  if (target === filesystemRoot) {
    await root(filesystemRoot);
    return;
  }
  const result = await pathScope(filesystemRoot, { label: "output directory" }).ensureDir(
    `${target}${path.sep}`,
  );
  if (!result.ok) {
    throw new Error(result.error);
  }
}
