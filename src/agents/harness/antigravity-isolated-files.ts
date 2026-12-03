import { execFile } from "node:child_process";
import path from "node:path";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { ANTIGRAVITY_FULL_PROJECTS } from "../../infra/antigravity-full-layout.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { prepareHostFileMutation } from "../host-file-write.js";
import {
  ISOLATED_LOCAL_EXEC_ENV,
  type IsolatedLocalToolRunner,
} from "../isolated-local-tool-runner.js";
import { SANDBOX_FILE_IDENTITY } from "../sandbox/file-mutation-identity.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.types.js";

const workerProjects = "/projects";
const bytesLimit = 256 * 1024;
const directoryLimit = 64;
const clientTails = new Map<string, Promise<void>>();

type FileInput = { filePath: string; cwd?: string; signal?: AbortSignal };
type MutationInput = Parameters<SandboxFsBridge["writeFile"]>[0];

function safeSegment(segment: string): boolean {
  return (
    Boolean(segment) &&
    segment !== "." &&
    segment !== ".." &&
    Buffer.from(segment, "utf8").toString("utf8") === segment &&
    !/[\\/\0]/u.test(segment) &&
    Buffer.byteLength(segment) <= 255
  );
}

function contains(root: string, candidate: string) {
  return candidate === root || candidate.startsWith(root + "/");
}

function missing() {
  return Object.assign(new Error("File not found in the Antigravity tool workspace."), {
    code: "ENOENT",
  });
}

/** One bounded typed request through the admitted client; never use the Gateway filesystem. */
export function createAntigravityIsolatedFileBridge(
  runner: IsolatedLocalToolRunner,
  workspace: string,
  assertActive: SessionSourceAssertion,
  turnSignal?: AbortSignal,
  readOnly = false,
): SandboxFsBridge {
  const full = runner.profile === "full";
  const exported = full ? ANTIGRAVITY_FULL_PROJECTS : workspace;
  if ((full && !contains(exported, workspace)) || exported === "/") {
    throw new Error("Antigravity filesystem placement is unavailable.");
  }
  const outside = full
    ? "Path outside the Antigravity Full projects export."
    : "Path outside the Antigravity session workspace.";
  const toHostPath = (candidate: string): string =>
    full && contains(workerProjects, candidate)
      ? exported + candidate.slice(workerProjects.length)
      : candidate;
  function resolvePath(input: FileInput) {
    const cwd = toHostPath(input.cwd ?? workspace);
    const requested = toHostPath(input.filePath);
    if (
      !contains(exported, cwd) ||
      path.posix.normalize(cwd) !== cwd ||
      /[\\\0]/u.test(requested) ||
      requested.split("/").includes("..")
    ) {
      throw new Error(outside);
    }
    const destination = path.posix.resolve(cwd, requested);
    const relativePath = path.posix.relative(exported, destination);
    if (
      !contains(exported, destination) ||
      Buffer.byteLength(destination) > 4096 ||
      (relativePath && !relativePath.split("/").every(safeSegment))
    ) {
      throw new Error(outside);
    }
    return { containerPath: destination, relativePath };
  }

  function checkedPath(input: FileInput, bound?: string) {
    const target = resolvePath(input).containerPath;
    if (bound !== undefined && bound !== target) {
      throw new Error("Antigravity file target differs from its authorized path.");
    }
    return target;
  }

  async function run(
    kind: "canonical-parent" | "stat" | "list" | "read" | "create" | "write" | "remove",
    target: string,
    options: string[],
    requestSignal?: AbortSignal,
    input?: Buffer,
  ) {
    const mutation = kind === "create" || kind === "write" || kind === "remove";
    if (readOnly && mutation) {
      throw new Error("Antigravity session workspace is read only.");
    }
    const signal =
      requestSignal && turnSignal
        ? AbortSignal.any([requestSignal, turnSignal])
        : (requestSignal ?? turnSignal);
    assertActive();
    signal?.throwIfAborted();
    const result = await enqueueKeyedTask({
      tails: clientTails,
      key: runner.executable,
      signal,
      task: async () => {
        // Keep the source owner through workspace mutations, just as for host file effects.
        await using effect =
          !full && mutation
            ? await prepareHostFileMutation(assertActive.prepareSessionSourceStorageEffect, signal)
            : undefined;
        assertActive();
        effect?.assertCurrent();
        return await new Promise<{ code: number; stdout: Buffer }>((resolve, reject) => {
          const child = execFile(
            runner.executable,
            full
              ? ["--filesystem", kind, target, ...options]
              : [
                  readOnly ? "--workspace-read-only" : "--workspace-files",
                  workspace,
                  kind,
                  target,
                  ...options,
                ],
            {
              encoding: "buffer",
              cwd: "/",
              env: ISOLATED_LOCAL_EXEC_ENV,
              shell: false,
              timeout: 125_000,
              maxBuffer: bytesLimit,
              signal,
            },
            (error, stdout) => {
              if (!error) {
                resolve({ code: 0, stdout });
              } else if (
                typeof error.code === "number" &&
                [2, 17, 27].includes(error.code) &&
                stdout.length === 0
              ) {
                resolve({ code: error.code, stdout });
              } else {
                reject(
                  new Error(
                    "Antigravity filesystem operation refused or unconfirmed; no fallback ran.",
                  ),
                );
              }
            },
          );
          // A rejected peer may close before accepting bytes. The child result owns settlement.
          child.stdin?.on("error", () => {});
          child.stdin?.end(input);
        });
      },
    });
    assertActive();
    signal?.throwIfAborted();
    return result;
  }

  async function resolveIdentity(input: FileInput) {
    const target = checkedPath(input);
    const parent = target === exported ? target : path.posix.dirname(target);
    const result = await run("canonical-parent", parent, [], input.signal);
    if (result.code !== 0 || result.stdout.length !== 0) {
      throw new Error("Antigravity could not verify the file parent.");
    }
    return target;
  }

  async function read(input: Parameters<SandboxFsBridge["readFile"]>[0]) {
    const target = checkedPath(input, input.expectedPolicyPath);
    const requested = input.maxBytes ?? bytesLimit;
    if (!Number.isSafeInteger(requested) || requested < 0) {
      throw new Error("Invalid read limit.");
    }
    const limit = Math.min(requested, bytesLimit);
    const result = await run("read", target, [String(limit)], input.signal);
    if (result.code === 2) {
      throw missing();
    }
    if (result.code !== 0 || result.stdout.length > limit) {
      throw new Error("Antigravity read refused or exceeded its byte limit.");
    }
    return {
      data: result.stdout,
      canonicalPath: target,
      workspaceRelativePath: contains(workspace, target)
        ? path.posix.relative(workspace, target)
        : undefined,
    };
  }

  async function mutate(input: MutationInput, kind: "write" | "create") {
    const target = checkedPath(input, input.pinnedPath);
    if (
      typeof input.data === "string" &&
      Buffer.byteLength(input.data, input.encoding ?? "utf8") > bytesLimit
    ) {
      throw new Error("Antigravity write exceeds its byte limit.");
    }
    const bytes = Buffer.isBuffer(input.data)
      ? input.data
      : Buffer.from(input.data, input.encoding ?? "utf8");
    if (bytes.length > bytesLimit) {
      throw new Error("Antigravity write exceeds its byte limit.");
    }
    const result = await run(
      kind,
      target,
      [input.mkdir === false ? "0" : "1"],
      input.signal,
      bytes,
    );
    if (kind === "create" && result.code === 17) {
      return "exists" as const;
    }
    if (result.code !== 0 || result.stdout.length !== 0) {
      throw new Error("Antigravity mutation refused or unconfirmed.");
    }
    return "created" as const;
  }

  const bridge: SandboxFsBridge & { [SANDBOX_FILE_IDENTITY]: typeof resolveIdentity } = {
    pathMappings: [
      { hostRoot: workspace, containerRoot: workspace },
      ...(workspace === exported ? [] : [{ hostRoot: exported, containerRoot: exported }]),
    ],
    resolvePath,
    [SANDBOX_FILE_IDENTITY]: resolveIdentity,
    resolveReadPolicyPath: resolveIdentity,
    async resolvePinnedMutationTarget(input) {
      if (readOnly || input.action === "mkdir" || input.action === "copy-destination") {
        throw new Error("Antigravity does not offer this file operation.");
      }
      const target = await resolveIdentity(input);
      return { policyPath: target, pinnedPath: target };
    },
    readFile: async (input) => (await read(input)).data,
    readFileWithSource: read,
    async stat(input) {
      const result = await run(
        "stat",
        checkedPath(input, input.expectedPolicyPath),
        [],
        input.signal,
      );
      if (result.code === 2) {
        return null;
      }
      if (result.code !== 0 || result.stdout.length > 128) {
        throw new Error("Invalid Antigravity stat result.");
      }
      const value: unknown = JSON.parse(result.stdout.toString("utf8"));
      if (!Array.isArray(value) || value.length !== 3) {
        throw new Error("Invalid Antigravity stat result.");
      }
      const [type, size, mtimeMs]: unknown[] = value;
      if (
        (type !== "file" && type !== "directory" && type !== "other") ||
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        typeof mtimeMs !== "number" ||
        !Number.isFinite(mtimeMs)
      ) {
        throw new Error("Invalid Antigravity stat result.");
      }
      return { type, size, mtimeMs };
    },
    async readDirectory(input) {
      const result = await run("list", checkedPath(input), [String(directoryLimit)], input.signal);
      if (result.code === 2) {
        throw missing();
      }
      if (result.code !== 0 || result.stdout.length > 65_536) {
        throw new Error("Invalid or oversized Antigravity listing.");
      }
      const value: unknown = JSON.parse(result.stdout.toString("utf8"));
      if (!Array.isArray(value) || value.length > directoryLimit) {
        throw new Error("Invalid Antigravity listing.");
      }
      return value.map((entry: unknown) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new Error("Invalid Antigravity directory entry.");
        }
        const [name, kind]: unknown[] = entry;
        if (
          typeof name !== "string" ||
          !safeSegment(name) ||
          (kind !== "file" && kind !== "directory")
        ) {
          throw new Error("Invalid Antigravity directory entry.");
        }
        return { name, isDirectory: kind === "directory", isFile: kind === "file" };
      });
    },
    async writeFile(input) {
      await mutate(input, "write");
    },
    createFileExclusive: (input) => mutate(input, "create"),
    async remove(input) {
      if (input.recursive) {
        throw new Error("Antigravity does not offer recursive removal.");
      }
      const result = await run("remove", checkedPath(input, input.pinnedPath), [], input.signal);
      if (result.code === 2 && input.force !== false) {
        return;
      }
      if (result.code !== 0 || result.stdout.length !== 0) {
        throw new Error("Antigravity removal refused or unconfirmed.");
      }
    },
    async mkdirp() {
      throw new Error("Antigravity does not offer standalone mkdir.");
    },
    async rename() {
      throw new Error("Antigravity does not offer standalone rename.");
    },
  };
  return bridge;
}
