import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isPathInside, root, sha256File } from "openclaw/plugin-sdk/file-access-runtime";
import type { SandboxBackendExecSpec, SandboxBackendHandle } from "openclaw/plugin-sdk/sandbox";
import { normalizeMxcPathForComparison } from "./path-comparison.js";

type Candidate = Parameters<NonNullable<SandboxBackendHandle["attestInstalledSkill"]>>[0];
type Identity = { dev: bigint; ino: bigint };
type ProtectedInstallation = { digest: string; directory: string; identities: Identity[] };
export type MxcFilesystemPolicy = { readonlyPaths: string[]; readwritePaths: string[] };

const MAX_INSTALLATION_ENTRIES = 10_000;
const MAX_INSTALLATION_BYTES = 128 * 1024 * 1024;

function inside(root: string, file: string) {
  return isPathInside(normalizeMxcPathForComparison(root), normalizeMxcPathForComparison(file));
}

async function digestPrivateInstallation(directory: string) {
  const tree = await root(directory);
  const digest = createHash("sha256");
  const pending = ["."];
  let entries = 0;
  let bytes = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    for await (const entry of tree.entries(parent, {
      order: "sorted",
      symlinks: "reject",
      maxEntries: MAX_INSTALLATION_ENTRIES - entries,
    })) {
      entries++;
      const relative = path.join(parent, entry.name);
      if (entry.isSymbolicLink || (!entry.isFile && !entry.isDirectory)) {
        return null;
      }
      digest.update(relative).update("\0");
      if (entry.isDirectory) {
        if ((await realpath(path.join(directory, relative))) !== path.join(directory, relative)) {
          return null;
        }
        digest.update("directory\0");
        pending.push(relative);
        continue;
      }
      // Hash the admitted handle, including native binaries. Names and marker identities alone
      // cannot distinguish a stale or changed helper in a previously synchronized directory.
      await using file = await tree.open(relative, { symlinks: "reject", hardlinks: "reject" });
      if (
        file.realPath !== path.join(directory, relative) ||
        file.stat.size > MAX_INSTALLATION_BYTES - bytes
      ) {
        return null;
      }
      const content = await sha256File(file.handle, { maxBytes: MAX_INSTALLATION_BYTES - bytes });
      bytes += content.bytes;
      digest.update("file\0").update(content.digest).update("\0");
    }
  }
  return digest.digest("hex");
}

async function inspectInstallation(
  candidate: Candidate,
  workspace: string,
  agentWorkspace: string,
  readonlyRoots: string[],
  writableRoots: string[],
): Promise<ProtectedInstallation | null> {
  const copy = path.dirname(candidate.materializedFile);
  const physicalWorkspace = await realpath(workspace);
  const directory = await realpath(copy);
  const source = await realpath(path.dirname(candidate.sourceFile));
  const sourceMarker = await realpath(candidate.sourceFile);
  if (
    path.dirname(directory) !== path.join(physicalWorkspace, "skills") ||
    directory !== path.join(physicalWorkspace, path.relative(workspace, copy)) ||
    sourceMarker !== candidate.synchronizedSourceFile ||
    source !== candidate.sourceRoot.realPath ||
    path.dirname(sourceMarker) !== source ||
    inside(await realpath(agentWorkspace), source) ||
    inside(physicalWorkspace, source) ||
    !readonlyRoots.includes(physicalWorkspace) ||
    writableRoots.some((root) =>
      [source, directory].some((target) => inside(root, target) || inside(target, root)),
    )
  ) {
    return null;
  }
  const ids = await Promise.all([
    stat(source, { bigint: true }),
    stat(sourceMarker, { bigint: true }),
    stat(directory, { bigint: true }),
    stat(candidate.materializedFile, { bigint: true }),
  ]);
  if (
    !ids[0].isDirectory() ||
    ids[0].dev.toString() !== candidate.sourceRoot.dev ||
    ids[0].ino.toString() !== candidate.sourceRoot.ino ||
    !ids[1].isFile() ||
    !ids[2].isDirectory() ||
    !ids[3].isFile() ||
    ids.some((id) => id.dev === 0n || id.ino === 0n)
  ) {
    return null;
  }
  const digest = await digestPrivateInstallation(source);
  return digest && digest === (await digestPrivateInstallation(directory))
    ? { digest, directory, identities: ids }
    : null;
}

export function createMxcInstalledSkillAttestation(
  workspace: string,
  agentWorkspace: string,
  readonlyWorkspace: boolean,
  configuredWritable: string[],
) {
  const commands = new WeakMap<
    object,
    {
      policy: MxcFilesystemPolicy;
      physical?: Promise<MxcFilesystemPolicy>;
    }
  >();
  async function physicalPolicy(policy: MxcFilesystemPolicy) {
    return {
      readonlyPaths: policy.readonlyPaths.includes(workspace) ? [await realpath(workspace)] : [],
      readwritePaths: await Promise.all(policy.readwritePaths.map((entry) => realpath(entry))),
    };
  }
  async function inspect(candidate: Candidate, policy: MxcFilesystemPolicy) {
    return inspectInstallation(
      candidate,
      workspace,
      agentWorkspace,
      policy.readonlyPaths,
      policy.readwritePaths,
    );
  }
  return {
    recordCommandPolicy(token: object, policy: MxcFilesystemPolicy) {
      commands.set(token, { policy });
    },
    async attest(candidate: Candidate) {
      if (!readonlyWorkspace) {
        return null;
      }
      let installation: ProtectedInstallation | null;
      try {
        installation = await inspect(
          candidate,
          await physicalPolicy({
            readonlyPaths: [workspace],
            readwritePaths: configuredWritable,
          }),
        );
      } catch {
        return null;
      }
      if (!installation) {
        return null;
      }
      const expected = installation;
      return {
        async assertCommand(spec: SandboxBackendExecSpec) {
          const token = spec.finalizeToken;
          const command =
            token !== null && typeof token === "object" ? commands.get(token) : undefined;
          if (!command) {
            throw new Error("MXC command has no matching filesystem policy.");
          }
          command.physical ??= physicalPolicy(command.policy);
          const current = await inspect(candidate, await command.physical);
          if (
            !current ||
            current.directory !== expected.directory ||
            current.digest !== expected.digest ||
            !current.identities.every((identity, index) => {
              const original = expected.identities[index];
              return original?.dev === identity.dev && original.ino === identity.ino;
            })
          ) {
            throw new Error(
              "MXC protected skill installation changed. Refresh the sandbox before running a command.",
            );
          }
        },
      };
    },
  };
}
