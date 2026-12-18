import path from "node:path";
import type { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type MemoryFileDiscovery = NonNullable<Parameters<typeof listMemoryFiles>[5]>;
type Sandbox = NonNullable<OpenClawPluginToolContext["sandbox"]>;
type Entry = { name: string; kind: string };

function nulFields(output: string): string[] {
  if (!output.endsWith("\0")) {
    throw new Error("Incomplete sandbox memory inventory output.");
  }
  return output.slice(0, -1).split("\0");
}

async function inspectEntries(
  sandbox: Sandbox,
  target: string,
  depth: 0 | 1,
  signal?: AbortSignal,
): Promise<Entry[]> {
  const result = await sandbox.run({
    argv: ["find", "-P", target, "-maxdepth", String(depth), "-printf", "%y\\0%P\\0"],
    signal,
  });
  if (result.code !== 0) {
    const parent = path.posix.dirname(target);
    if (parent !== target) {
      const entries = await inspectEntries(sandbox, parent, 1, signal);
      if (
        entries[0]?.kind !== "l" &&
        (entries[0]?.kind !== "d" ||
          !entries.slice(1).some((entry) => entry.name === path.posix.basename(target)))
      ) {
        throw Object.assign(new Error(`Memory source does not exist: ${target}`), {
          code: "ENOENT",
        });
      }
    }
    throw new Error(`Could not inspect sandbox memory source: ${target} (exit ${result.code}).`);
  }
  const fields = nulFields(result.stdout);
  if (fields.length % 2 !== 0) {
    throw new Error("Invalid sandbox memory inventory output.");
  }
  const entries: Entry[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const kind = fields[index]!;
    const name = fields[index + 1]!;
    if (
      !/^[bcdflpsD]$/u.test(kind) ||
      (index === 0 ? name !== "" : !name || name === "." || name === ".." || name.includes("/"))
    ) {
      throw new Error("Invalid sandbox memory directory entry.");
    }
    entries.push({ name, kind });
  }
  return entries;
}

function metadata(entry: Entry) {
  return {
    isFile: entry.kind === "f",
    isDirectory: entry.kind === "d",
    isSymbolicLink: entry.kind === "l",
  };
}

export function createSandboxMemoryDiscovery(
  tool: OpenClawPluginToolContext,
  sandbox: Sandbox,
  signal?: AbortSignal,
  workspaceHint = tool.fsPolicy?.root ?? tool.workspaceDir,
) {
  const binding = tool.toolBindings?.knowledge_memory_import_workspace;
  const bound =
    isRecord(binding) &&
    typeof binding.workspaceDir === "string" &&
    typeof binding.resolvePath === "function"
      ? { workspaceDir: binding.workspaceDir, resolvePath: binding.resolvePath }
      : undefined;
  const workspaceDir = bound?.workspaceDir ?? workspaceHint ?? sandbox.workspaceDir;
  const resolvePath = (filePath: string): string => {
    let resolved: unknown;
    if (bound) {
      resolved = bound.resolvePath(filePath);
    } else {
      const relative = path.relative(workspaceDir, filePath);
      if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
        throw new Error("The configured memory path has no sandbox mount mapping.");
      }
      resolved = path.posix.join(sandbox.workspaceDir, ...relative.split(path.sep));
    }
    if (
      typeof resolved !== "string" ||
      !path.posix.isAbsolute(resolved) ||
      resolved.includes("\0")
    ) {
      throw new Error("Invalid sandbox memory path mapping.");
    }
    return path.posix.resolve(resolved);
  };
  const discovery: MemoryFileDiscovery = {
    async stat(filePath) {
      const entries = await inspectEntries(sandbox, resolvePath(filePath), 0, signal);
      return metadata(entries[0]!);
    },
    async listDirectory(directory) {
      const entries = await inspectEntries(sandbox, resolvePath(directory), 1, signal);
      if (entries[0]?.kind === "l") {
        return [];
      }
      if (entries[0]?.kind !== "d") {
        throw Object.assign(new Error(`Not a memory directory: ${directory}`), { code: "ENOTDIR" });
      }
      return entries.slice(1).map((entry) => Object.assign(metadata(entry), { name: entry.name }));
    },
    async realpaths(filePaths) {
      const canonical: string[] = [];
      let batch: string[] = [];
      let bytes = 0;
      const flush = async () => {
        if (!batch.length) {
          return;
        }
        const result = await sandbox.run({
          argv: ["readlink", "-e", "-z", "--", ...batch],
          signal,
        });
        if (result.code !== 0) {
          throw new Error("Could not resolve all sandbox memory source paths.");
        }
        const paths = nulFields(result.stdout);
        if (paths.length !== batch.length || paths.some((entry) => !path.posix.isAbsolute(entry))) {
          throw new Error("Incomplete canonical sandbox memory paths.");
        }
        canonical.push(...paths);
        batch = [];
        bytes = 0;
      };
      for (const filePath of filePaths) {
        const target = resolvePath(filePath);
        const size = Buffer.byteLength(target) + 1;
        if (batch.length >= 64 || bytes + size > 32_768) {
          await flush();
        }
        batch.push(target);
        bytes += size;
      }
      await flush();
      return canonical;
    },
  };
  return { workspaceDir, sourceRoot: resolvePath(workspaceDir), resolvePath, discovery };
}
