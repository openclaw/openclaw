import {
  root,
  type RootWalkEntry,
  type RootWalkOptions,
  type RootWalkSymlinkPolicy,
} from "@openclaw/fs-safe/root";

export type { RootWalkEntry, RootWalkOptions } from "@openclaw/fs-safe/root";

export async function* walkRootDirectory<
  Policy extends RootWalkSymlinkPolicy = "skip" | "follow-within-root",
>(
  rootDir: string,
  relativePath: string,
  options: RootWalkOptions<Policy>,
): AsyncGenerator<RootWalkEntry<Policy>> {
  const capability = await root(rootDir);
  yield* capability.walk(relativePath, options);
}
