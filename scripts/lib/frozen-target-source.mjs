import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const maxObjectBytes = 16 * 1024 * 1024;
const maxReadBytes = 64 * 1024 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function createFrozenTargetSource(root, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("selected source requires a full lowercase commit SHA");
  }
  const deadline = Date.now() + 30_000;
  let remainingBytes = maxReadBytes;
  // Ambient Git routing must not redirect a selected repository or its objects.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  Object.assign(env, {
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  const git = (...args) => {
    try {
      const timeout = deadline - Date.now();
      if (timeout <= 0 || remainingBytes <= 0) {
        throw new Error("source read limit exceeded");
      }
      const output = execFileSync("git", ["-C", root, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout,
        maxBuffer: Math.min(maxObjectBytes, remainingBytes),
      });
      remainingBytes -= output.length;
      return output;
    } catch {
      throw new Error(`unable to read selected source (${args[0]})`);
    }
  };
  const version = /^git version (\d+)\.(\d+)/.exec(textDecoder.decode(git("--version")));
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 45)) {
    throw new Error("frozen source reads require Git 2.45 or newer (no lazy fetch)");
  }
  if (textDecoder.decode(git("rev-parse", "--verify", "HEAD")).trim() !== sha) {
    throw new Error("selected source checkout does not match OPENCLAW_SELECTED_SHA");
  }
  const readObject = (oid, type) => {
    const content = git("cat-file", type, oid);
    // Hash the expected type too: typed cat-file can dereference a commit or tag.
    const actual = createHash("sha1")
      .update(`${type} ${content.length}\0`)
      .update(content)
      .digest("hex");
    if (actual !== oid) {
      throw new Error("unable to read selected source (object hash mismatch)");
    }
    return content;
  };
  // Trees belong to this pinned reader; retain only entries verified within its read budget.
  const trees = new Map();
  const readTree = (oid) => {
    const cached = trees.get(oid);
    if (cached && Date.now() < deadline && remainingBytes > 0) {
      return cached;
    }
    const content = readObject(oid, "tree");
    const names = new Set();
    const entries = [];
    let listingBytes = 0;
    for (let offset = 0; offset < content.length;) {
      const space = content.indexOf(32, offset);
      const end = content.indexOf(0, offset);
      if (space <= offset || end <= space + 1 || end + 21 > content.length) {
        throw new Error("invalid selected source tree entry");
      }
      // Match Git's uint16 mode parser and canon_mode, including old permission variants.
      let rawMode = 0;
      for (let index = offset; index < space; index++) {
        const digit = content[index] - 48;
        if (digit < 0 || digit > 7) {
          throw new Error("invalid selected source tree entry");
        }
        rawMode = ((rawMode << 3) + digit) & 0xffff;
      }
      const kind = rawMode & 0o170000;
      const mode =
        kind === 0o100000
          ? rawMode & 0o100
            ? "100755"
            : "100644"
          : kind === 0o120000
            ? "120000"
            : kind === 0o040000
              ? "040000"
              : "160000";
      const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
      const name = textDecoder.decode(content.subarray(space + 1, end));
      if (name.includes("/") || names.has(name) || name === "." || name === "..") {
        throw new Error("invalid selected source tree entry");
      }
      // Keep the previous ls-tree output charge without rereading verified tree bytes.
      listingBytes += (type === "commit" ? 56 : 54) + end - space - 1;
      if (listingBytes > Math.min(maxObjectBytes, remainingBytes)) {
        throw new Error("unable to read selected source (ls-tree)");
      }
      names.add(name);
      entries.push({ mode, type, oid: content.subarray(end + 1, end + 21).toString("hex"), name });
      offset = end + 21;
    }
    if (Date.now() >= deadline || remainingBytes <= 0) {
      throw new Error("unable to read selected source (ls-tree)");
    }
    remainingBytes -= listingBytes;
    trees.set(oid, entries);
    return entries;
  };
  const commit = readObject(sha, "commit");
  const rootTree = /^tree ([0-9a-f]{40})\n/.exec(textDecoder.decode(commit))?.[1];
  if (!rootTree) {
    throw new Error("invalid selected source commit tree");
  }
  const rootEntries = readTree(rootTree);
  const blobs = new Map();
  const lookup = (relativePath, type) => {
    const parts = relativePath.split("/");
    if (
      relativePath.length > 4096 ||
      parts.length > 64 ||
      parts.some((part) => !part || part === "." || part === ".." || /[\0\\]/.test(part))
    ) {
      throw new Error("unsafe selected source path");
    }
    let entries = rootEntries;
    for (const [index, part] of parts.entries()) {
      const entry = entries.find((candidate) => candidate.name === part);
      if (!entry) {
        return null;
      }
      const expectedType = index === parts.length - 1 ? type : "tree";
      const validMode =
        expectedType === "tree"
          ? entry.mode === "040000"
          : entry.mode === "100644" || entry.mode === "100755";
      if (entry.type !== expectedType || !validMode) {
        throw new Error(
          `expected ${expectedType === "tree" ? "committed directory" : "regular committed file"} for ${relativePath}`,
        );
      }
      if (index === parts.length - 1) {
        const content = readObject(entry.oid, expectedType);
        if (expectedType === "blob") {
          blobs.set(relativePath, entry.oid);
        }
        return content;
      }
      entries = readTree(entry.oid);
    }
    return null;
  };
  return {
    blobIdentities() {
      return [...blobs]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([path, oid]) => ({ path, oid }));
    },
    readDirectory(relativePath) {
      const content = lookup(relativePath, "tree");
      if (content === null) {
        return null;
      }
      const oid = createHash("sha1")
        .update(`tree ${content.length}\0`)
        .update(content)
        .digest("hex");
      const paths = [];
      const visit = (tree, prefix, depth) => {
        if (depth > 64 || paths.length > 4096) {
          throw new Error("source directory limit exceeded");
        }
        for (const entry of readTree(tree)) {
          const path = `${prefix}/${entry.name}`;
          if (entry.type === "tree" && entry.mode === "040000") {
            visit(entry.oid, path, depth + 1);
          } else {
            lookup(path, "blob");
            paths.push(path);
          }
        }
      };
      visit(oid, relativePath, 0);
      return paths.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    containingBranches(prefix) {
      if (!/^refs\/remotes\/origin\/[a-z0-9/-]+$/.test(prefix)) {
        throw new Error("invalid frozen ancestry scope");
      }
      if (textDecoder.decode(git("rev-parse", "--is-shallow-repository")).trim() !== "false") {
        throw new Error("frozen ancestry requires already-acquired history");
      }
      return textDecoder
        .decode(git("for-each-ref", "--format=%(refname:short)", "--contains", sha, prefix))
        .split("\n")
        .filter(Boolean);
    },
    readText(relativePath) {
      const content = lookup(relativePath, "blob");
      return content === null ? null : textDecoder.decode(content);
    },
    hasPath(relativePath) {
      return lookup(relativePath, "blob") !== null;
    },
    hasDirectory(relativePath) {
      return lookup(relativePath, "tree") !== null;
    },
  };
}

let invokedAsMain = false;
if (process.argv[1]) {
  try {
    invokedAsMain =
      realpathSync.native(fileURLToPath(import.meta.url)) === realpathSync.native(process.argv[1]);
  } catch {
    // Inline and stdin importers need not have a filesystem entrypoint.
  }
}

if (invokedAsMain) {
  try {
    const [operation, root, sha, relativePath, needle] = process.argv.slice(2);
    const source = createFrozenTargetSource(root, sha);
    let present = true;
    switch (operation) {
      case "validate":
        break;
      case "has":
        present = source.hasPath(relativePath);
        break;
      case "directory":
        present = source.hasDirectory(relativePath);
        break;
      case "contains":
        if (!needle) {
          throw new Error("missing selected source text");
        }
        // Consume the bounded blob before matching; no early grep/SIGPIPE exit.
        present = source.readText(relativePath)?.includes(needle) ?? false;
        break;
      default:
        throw new Error("unknown frozen source operation");
    }
    process.exitCode = present ? 0 : 1;
  } catch (error) {
    console.error(`frozen source: ${error.message}`);
    process.exitCode = 2;
  }
}
