import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

type RemoteSkillsManifest = Record<
  string,
  [kind: "directory" | "file" | "link" | "other", mode: number, links: number, data: string]
>;

async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) {
    digest.update(chunk);
  }
  return digest.digest("hex");
}

export async function describeSkillsWorkspace(
  rootDir: string,
  signal?: AbortSignal,
): Promise<RemoteSkillsManifest> {
  const manifest: RemoteSkillsManifest = {};
  const linkedPaths = new Map<string, string[]>();
  const visit = async (relativeDir: string): Promise<void> => {
    for (const name of await fs.readdir(path.join(rootDir, relativeDir))) {
      signal?.throwIfAborted();
      const relativePath = path.posix.join(relativeDir, name);
      const entryPath = path.join(rootDir, relativePath);
      const entry = await fs.lstat(entryPath);
      const mode = entry.mode & 0o777;
      if (entry.isSymbolicLink()) {
        manifest[relativePath] = ["link", 0, 1, await fs.readlink(entryPath)];
      } else if (entry.isDirectory()) {
        manifest[relativePath] = ["directory", mode, 1, ""];
        await visit(relativePath);
      } else if (entry.isFile()) {
        const inode = `${entry.dev}:${entry.ino}`;
        const paths = [...(linkedPaths.get(inode) ?? []), relativePath];
        linkedPaths.set(inode, paths);
        manifest[relativePath] = ["file", mode, 1, await hashFile(entryPath, signal)];
        for (const linkedPath of paths) {
          manifest[linkedPath]![2] = paths.length;
        }
      } else {
        manifest[relativePath] = ["other", mode, 1, ""];
      }
    }
  };
  await visit("");
  return manifest;
}
