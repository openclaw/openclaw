import { root, type RootWalkEntry, type RootWalkOptions } from "@openclaw/fs-safe/root";

export type { RootWalkEntry, RootWalkOptions } from "@openclaw/fs-safe/root";

export function walkRootDirectory(
  rootDir: string,
  relativePath: string,
  options: RootWalkOptions<"include">,
): AsyncGenerator<RootWalkEntry<"include">>;
export function walkRootDirectory(
  rootDir: string,
  relativePath: string,
  options: RootWalkOptions,
): AsyncGenerator<RootWalkEntry>;
export async function* walkRootDirectory(
  rootDir: string,
  relativePath: string,
  options: RootWalkOptions | RootWalkOptions<"include">,
): AsyncGenerator<RootWalkEntry<"include">> {
  const capability = await root(rootDir);
  // SAFETY: walk() follows the runtime symlinkPolicy, so only "include" callers get symlink entries.
  yield* capability.walk(relativePath, options as RootWalkOptions<"include">);
}
