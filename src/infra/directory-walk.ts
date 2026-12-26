import fs, { type Dirent } from "node:fs";
import path from "node:path";

export type DirectoryWalkOptions = {
  maxDepth?: number;
  maxEntries?: number;
  skipDirectory?: (entry: DirectoryWalkEntry) => boolean;
};

export type DirectoryWalkEntry = { relativePath: string; dirent: Dirent };

export class DirectoryWalkLimitError extends Error {
  override name = "DirectoryWalkLimitError";
  readonly code = "ERR_DIRECTORY_WALK_LIMIT";
  readonly limit: "maxDepth" | "maxEntries";
  readonly maximum: number;

  constructor(root: string, limit: "maxDepth" | "maxEntries", maximum: number) {
    super(
      `Directory scan of ${root} exceeded ${limit}=${maximum}; narrow the scan or raise its explicit limit.`,
    );
    this.limit = limit;
    this.maximum = maximum;
  }
}

function createWalk(
  root: string,
  options: DirectoryWalkOptions,
  visit: (entry: DirectoryWalkEntry) => void,
) {
  const maxDepth = options.maxDepth ?? 64;
  const maxEntries = options.maxEntries ?? 100_000;
  for (const [name, value] of Object.entries({ maxDepth, maxEntries })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(name + " must be a nonnegative safe integer");
    }
  }
  let visited = 0;
  const pending = [{ relativePath: "", depth: 1 }];
  return {
    pending,
    add(dirent: Dirent, parent: { relativePath: string; depth: number }) {
      if (parent.depth > maxDepth) {
        throw new DirectoryWalkLimitError(root, "maxDepth", maxDepth);
      }
      if (visited >= maxEntries) {
        throw new DirectoryWalkLimitError(root, "maxEntries", maxEntries);
      }
      visited += 1;
      const relativePath = path.join(parent.relativePath, dirent.name);
      const entry = { relativePath, dirent };
      visit(entry);
      if (dirent.isDirectory() && !options.skipDirectory?.(entry)) {
        pending.push({ relativePath, depth: parent.depth + 1 });
      }
    },
  };
}

function compareEntries(a: DirectoryWalkEntry, b: DirectoryWalkEntry): number {
  return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
}

export async function visitDirectoryTreeStrict(
  root: string,
  visit: (entry: DirectoryWalkEntry) => void,
  options: DirectoryWalkOptions = {},
): Promise<void> {
  const walk = createWalk(root, options, visit);
  if ((await fs.promises.lstat(path.resolve(root))).isSymbolicLink()) {
    throw Object.assign(new Error("Directory scan root must not be a symlink: " + root), {
      code: "ERR_DIRECTORY_WALK_ROOT_SYMLINK",
    });
  }
  for (let parent = walk.pending.pop(); parent; parent = walk.pending.pop()) {
    const directory = await fs.promises.opendir(path.join(root, parent.relativePath));
    for await (const entry of directory) {
      walk.add(entry, parent);
    }
  }
}

export async function listDirectoryTreeStrict(
  root: string,
  options: DirectoryWalkOptions = {},
): Promise<DirectoryWalkEntry[]> {
  const entries: DirectoryWalkEntry[] = [];
  await visitDirectoryTreeStrict(root, (entry) => entries.push(entry), options);
  return entries.toSorted(compareEntries);
}

export function visitDirectoryTreeStrictSync(
  root: string,
  visit: (entry: DirectoryWalkEntry) => void,
  options: DirectoryWalkOptions = {},
): void {
  const walk = createWalk(root, options, visit);
  if (fs.lstatSync(path.resolve(root)).isSymbolicLink()) {
    throw Object.assign(new Error("Directory scan root must not be a symlink: " + root), {
      code: "ERR_DIRECTORY_WALK_ROOT_SYMLINK",
    });
  }
  for (let parent = walk.pending.pop(); parent; parent = walk.pending.pop()) {
    const directory = fs.opendirSync(path.join(root, parent.relativePath));
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        walk.add(entry, parent);
      }
    } finally {
      directory.closeSync();
    }
  }
}

export function listDirectoryTreeStrictSync(
  root: string,
  options: DirectoryWalkOptions = {},
): DirectoryWalkEntry[] {
  const entries: DirectoryWalkEntry[] = [];
  visitDirectoryTreeStrictSync(root, (entry) => entries.push(entry), options);
  return entries.toSorted(compareEntries);
}
