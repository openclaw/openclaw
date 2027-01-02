import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  isPathInside,
  root as openSkillRoot,
  sha256File,
} from "openclaw/plugin-sdk/file-access-runtime";
import type { SandboxBackendExecSpec, SandboxBackendHandle } from "openclaw/plugin-sdk/sandbox";
import { normalizeMxcPathForComparison } from "./path-comparison.js";

type Candidate = Parameters<NonNullable<SandboxBackendHandle["attestInstalledSkill"]>>[0];
type Identity = { dev: bigint; ino: bigint };
type ProtectedInstallation = { digest: string; directory: string; identities: Identity[] };
type InstallationInspection = ProtectedInstallation | "policy-conflict" | "changed-copy" | null;
export type MxcFilesystemPolicy = { readonlyPaths: string[]; readwritePaths: string[] };

const MAX_INSTALLATION_ENTRIES = 10_000;
const MAX_INSTALLATION_BYTES = 128 * 1024 * 1024;
const CHANGED_INSTALLATION_RECOVERY =
  "MXC protected skill installation changed. When the sandbox is idle, restore the trusted source if needed and move the generated skills directory out of the sandbox workspace. Start a new turn to synchronize skills again.";

function inside(root: string, file: string) {
  return isPathInside(normalizeMxcPathForComparison(root), normalizeMxcPathForComparison(file));
}

async function digestPrivateInstallation(directory: string) {
  const tree = await openSkillRoot(directory);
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
): Promise<InstallationInspection> {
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
    inside(physicalWorkspace, source)
  ) {
    return null;
  }
  if (
    !readonlyRoots.includes(physicalWorkspace) ||
    writableRoots.some((root) =>
      [source, directory].some((target) => inside(root, target) || inside(target, root)),
    )
  ) {
    return "policy-conflict";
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
  const copyDigest = digest && (await digestPrivateInstallation(directory));
  if (!digest || !copyDigest) {
    return null;
  }
  return digest === copyDigest ? { digest, directory, identities: ids } : "changed-copy";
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
    attest: async (candidate: Candidate) => {
      if (!readonlyWorkspace) {
        return null;
      }
      let installation: InstallationInspection;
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
      if (installation === "changed-copy") {
        const name = path.basename(path.dirname(candidate.materializedFile));
        console.warn(
          `[mxc] Withholding installed skill ${JSON.stringify(name)}. ${CHANGED_INSTALLATION_RECOVERY}`,
        );
      }
      if (!installation || typeof installation === "string") {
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
          let current: InstallationInspection = null;
          let cause: unknown;
          try {
            command.physical ??= physicalPolicy(command.policy);
            current = await inspect(candidate, await command.physical);
          } catch (error) {
            cause = error;
          }
          if (current === "policy-conflict") {
            throw new Error(
              "MXC command policy cannot protect this installed skill. Use a read-only workspace and remove writable grants overlapping the source or synchronized directory.",
            );
          }
          if (
            current &&
            typeof current !== "string" &&
            current.directory === expected.directory &&
            current.digest === expected.digest &&
            current.identities.every((identity, index) => {
              const original = expected.identities[index];
              return original?.dev === identity.dev && original.ino === identity.ino;
            })
          ) {
            return;
          }
          throw new Error(CHANGED_INSTALLATION_RECOVERY, { cause });
        },
      };
    },
  };
}
