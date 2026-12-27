import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isPathInside, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { SandboxBackendExecSpec, SandboxBackendHandle } from "openclaw/plugin-sdk/sandbox";
import { normalizeMxcPathForComparison } from "./path-comparison.js";

type Candidate = Parameters<NonNullable<SandboxBackendHandle["attestInstalledSkill"]>>[0];
type Identity = { dev: bigint; ino: bigint };
type ProtectedInstallation = { directory: string; identities: Identity[] };
export type MxcFilesystemPolicy = { readonlyPaths: string[]; readwritePaths: string[] };

function inside(root: string, file: string) {
  return isPathInside(normalizeMxcPathForComparison(root), normalizeMxcPathForComparison(file));
}

async function hasOnlyPrivateEntries(directory: string) {
  const tree = await root(directory);
  const pending = ["."];
  let entries = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    for (const name of await tree.list(parent)) {
      if (++entries > 10_000) {
        return false;
      }
      const relative = path.join(parent, name);
      const entry = path.join(directory, relative);
      const metadata = await lstat(entry);
      if (metadata.isSymbolicLink() || (await realpath(entry)) !== entry) {
        return false;
      }
      if (metadata.isDirectory()) {
        pending.push(relative);
      } else if (!metadata.isFile() || metadata.nlink !== 1) {
        return false;
      }
    }
  }
  return true;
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
    !ids[1].isFile() ||
    !ids[2].isDirectory() ||
    !ids[3].isFile() ||
    ids.some((id) => id.dev === 0n || id.ino === 0n)
  ) {
    return null;
  }
  return (await hasOnlyPrivateEntries(source)) && (await hasOnlyPrivateEntries(directory))
    ? { directory, identities: ids }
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
        containerRoot: expected.directory,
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
