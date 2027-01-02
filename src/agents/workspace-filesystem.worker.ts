import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { sha256File } from "@openclaw/fs-safe/durability";
import { openRootFile } from "../infra/boundary-file-read.js";
import { isHardlinkFallbackError } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import { FsSafeError, openLocalFileSafely, root as fsRoot, type Root } from "../infra/fs-safe.js";
import { lstatIfExists, statIfExists } from "../infra/path-existence.js";
import { encodeNativeWorkerFailure } from "../infra/worker-native-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  STAGED_INPUT_GITIGNORE,
  ensureStagedInputDirectory,
  stagedInputDirectory,
} from "../media/staged-inputs.js";
import { resolveUserPath } from "../utils.js";
import { toRelativeSandboxPath, toRelativeWorkspacePath } from "./path-policy.js";
import { assertSandboxStateOwnerPathCurrent } from "./sandbox/state-owner-path.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  GENERATED_WORKSPACE_BOOTSTRAP_FILENAMES,
} from "./workspace-bootstrap-policy.js";
import {
  readWorkspaceBootstrapFile,
  workspaceBootstrapFileMaxBytes,
} from "./workspace-bootstrap-read.js";
import { readLocalWorkspaceFileWithGuards } from "./workspace-file-read.js";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReply,
  WorkspaceLegacyResetOperation,
} from "./workspace-filesystem.types.js";
import {
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
} from "./workspace-legacy-state.js";
import { assertWorkspaceFilesystemEvidence } from "./workspace-state-guard.js";
import { WorkspaceAliasRepointedError } from "./workspace-state-identity.js";
import { resolveHostWorkspaceRoot } from "./workspace-write-scope.js";

const log = createSubsystemLogger("sandbox-workspace");
const REUSABLE_INPUT_DIRECTORIES = 4;

async function readStagedInput(params: {
  root: Root;
  dir: string;
  stagedPath: string;
  size: number;
  sourceDigest: () => Promise<string>;
  signal?: AbortSignal;
}): Promise<"missing" | "intact" | "unusable"> {
  const { root, dir, stagedPath, size, sourceDigest, signal } = params;
  try {
    await using staged = await root.open(stagedPath, { symlinks: "reject", hardlinks: "reject" });
    if (staged.stat.size !== size) {
      return "unusable";
    }
    await ensureStagedInputDirectory(root, path.posix.dirname(stagedPath), signal);
    for (const editable of [stagedPath, path.posix.dirname(stagedPath)]) {
      await fs.access(path.join(dir, editable), fs.constants.W_OK);
    }
    const { digest } = await sha256File(staged.handle, { maxBytes: size, signal });
    return digest === (await sourceDigest()) ? "intact" : "unusable";
  } catch (error) {
    signal?.throwIfAborted();
    return error instanceof FsSafeError && error.code === "not-found" ? "missing" : "unusable";
  }
}

function isUnusableStagedInput(error: unknown): boolean {
  const cause = error instanceof FsSafeError ? error.cause : error;
  return (
    (error instanceof FsSafeError && error.code === "already-exists") ||
    hasErrnoCode(cause, "EACCES") ||
    hasErrnoCode(cause, "EPERM")
  );
}

async function hasPlainWorkspacePermissions(dir: string): Promise<boolean> {
  const run = promisify(execFile);
  const options = { env: { LC_ALL: "C" } };
  if (process.platform === "darwin") {
    const { stdout, stderr } = await run("/bin/ls", ["-ldne", dir], options);
    return !stderr && /^d[\w-]{9}[@.]?\s/.test(stdout) && !stdout.trimEnd().includes("\n");
  }
  if (process.platform !== "linux") {
    return true;
  }
  if (await statIfExists("/usr/bin/getfacl")) {
    const { stdout, stderr } = await run("/usr/bin/getfacl", ["-cpEn", "--", dir], options);
    return (
      !stderr && /^user::[rwx-]{3}\ngroup::[rwx-]{3}\nother::[rwx-]{3}$/.test(stdout.trimEnd())
    );
  }
  const probe = `import errno, os, sys
for key in ("system.posix_acl_access", "system.posix_acl_default"):
    try:
        os.getxattr(sys.argv[1], key)
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise
    else:
        sys.exit(1)
print("absent")`;
  const { stdout, stderr } = await run("/usr/bin/python3", ["-IS", "-c", probe, dir], options);
  return !stderr && stdout === "absent\n";
}

async function assertSharedOwnerAccess(
  parent: Stats,
  folder: Stats,
  user: string | undefined,
  existingDir?: string,
) {
  if (!user || folder.uid === parent.uid) {
    return;
  }
  const [uid = "", gid] = user.split(":");
  if (/^\d+$/u.test(uid) && Number(uid) !== parent.uid && Number(uid) !== folder.uid) {
    return;
  }
  const sameGroup =
    gid !== undefined &&
    /^\d+$/u.test(gid) &&
    Number(gid) === parent.gid &&
    folder.gid === parent.gid;
  const required = sameGroup ? 0o770 : 0o777;
  if (
    ((parent.mode | folder.mode) & 0o1000) !== 0 ||
    (parent.mode & folder.mode & required) !== required ||
    (existingDir &&
      (!(await hasPlainWorkspacePermissions(path.dirname(existingDir)).catch(() => false)) ||
        !(await hasPlainWorkspacePermissions(existingDir).catch(() => false))))
  ) {
    throw new Error(
      "Cannot preserve access for the configured sandbox user. Have the parent folder's owner prepare the shared folder with the same owner, group and permissions as the parent, then retry.",
    );
  }
}

async function prepareSharedWorkspace(
  dir: string,
  user: string | undefined,
  existing: boolean,
  assertCurrent: () => void,
): Promise<boolean> {
  if (existing && !user) {
    return false;
  }
  const parentDir = path.dirname(dir);
  const parent = await statIfExists(parentDir);
  const uid = process.geteuid?.();
  if (!parent || uid === undefined) {
    return false;
  }
  if (existing) {
    await assertSharedOwnerAccess(parent, await fs.stat(dir), user, dir);
    return false;
  }
  const recovery =
    "Cannot preserve sandbox workspace permissions. Have the owner prepare the shared folder with the same access as the parent, then retry.";
  const plain = await hasPlainWorkspacePermissions(parentDir).catch(() => false);
  if (!plain) {
    throw new Error(recovery);
  }
  const root = await fsRoot(parentDir);
  assertCurrent();
  const stage = await fs.mkdtemp(path.join(parentDir, ".workspace-"));
  let moved = false;
  try {
    await using folder = await fs.open(stage, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const child = await folder.stat();
    const assertStage = () => {
      const current = lstatSync(stage);
      if (child.uid !== uid || current.dev !== child.dev || current.ino !== child.ino) {
        throw new Error("Shared workspace changed during creation");
      }
      assertCurrent();
    };
    const mode = parent.mode & 0o3777;
    let owner = parent.uid;
    if (child.uid !== owner || child.gid !== parent.gid) {
      assertStage();
      try {
        await folder.chown(owner, parent.gid);
      } catch (error) {
        if (
          !hasErrnoCode(error, "EPERM") ||
          child.gid !== parent.gid ||
          (mode & 0o1770) !== 0o770
        ) {
          throw error;
        }
        owner = uid;
      }
    }
    assertStage();
    await folder.chmod(mode);
    const actual = await folder.stat();
    if (actual.uid !== owner || actual.gid !== parent.gid || (actual.mode & 0o3777) !== mode) {
      throw new Error(recovery);
    }
    await assertSharedOwnerAccess(parent, actual, user);
    await root.move(path.basename(stage), path.basename(dir), {
      assertBeforeMutation: assertStage,
    });
    moved = true;
    return true;
  } catch (error) {
    if (
      (error instanceof FsSafeError && error.code === "helper-unavailable") ||
      hasErrnoCode(error, "EPERM") ||
      hasErrnoCode(error, "EACCES")
    ) {
      throw new Error(recovery, { cause: error });
    }
    throw error;
  } finally {
    if (!moved) {
      await fs.rmdir(stage);
    }
  }
}

async function removeLegacyState(
  operation: WorkspaceLegacyResetOperation,
  grant: () => void,
): Promise<Extract<WorkspaceFilesystemReply, { type: "workspace-legacy-reset" }>> {
  const result: Extract<WorkspaceFilesystemReply, { type: "workspace-legacy-reset" }> = {
    type: "workspace-legacy-reset",
    removedPaths: [],
    warnings: [],
  };
  for (const candidate of operation.plan.candidates) {
    const { root: evidence, sourcePath } = candidate;
    try {
      lstatSync(evidence.workspaceDir);
      if ("error" in evidence) {
        result.warnings.push({ sourcePath, action: "inspect", error: evidence.error });
        continue;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        result.warnings.push({ sourcePath, action: "inspect", error: String(error) });
      }
      continue;
    }
    let authorityRefused = false;
    try {
      const relativePath = path.relative(evidence.workspaceDir, sourcePath);
      const sourceRoot = await fsRoot(evidence.canonical, {
        hardlinks: "reject",
        maxBytes: LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
        symlinks: "reject",
      });
      if (!(await sourceRoot.exists(relativePath))) {
        continue;
      }
      if (candidate.requireAttestationHeader) {
        const snapshot = await sourceRoot.read(relativePath);
        if (
          snapshot.buffer
            .subarray(0, LEGACY_WORKSPACE_ATTESTATION_HEADER.length + 1)
            .toString("utf8") !== `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`
        ) {
          continue;
        }
      }
      if (operation.dryRun) {
        assertWorkspaceFilesystemEvidence(evidence);
      } else {
        await sourceRoot.remove(relativePath, {
          assertBeforeMutation: () => {
            assertWorkspaceFilesystemEvidence(evidence);
            try {
              grant();
            } catch (error) {
              authorityRefused = true;
              throw error;
            }
          },
        });
      }
      result.removedPaths.push(sourcePath);
    } catch (error) {
      result.warnings.push({
        sourcePath,
        action: "remove",
        error: String(error),
        authorityRefused,
      });
    }
  }
  return result;
}

export async function executeWorkspaceFilesystemOperation(
  command: WorkspaceFilesystemCommand,
  grant: () => void,
  signal?: AbortSignal,
): Promise<WorkspaceFilesystemReply> {
  try {
    const { operation, filesystem } = command;
    if (operation.kind === "legacy-reset") {
      return await removeLegacyState(operation, grant);
    }
    const original = filesystem.find(
      (evidence) => evidence.workspaceDir === path.resolve(resolveUserPath(operation.dir)),
    );
    if (!original) {
      throw new Error("Workspace filesystem effect has no original target");
    }
    const assertCurrent = () => {
      for (const evidence of filesystem) {
        assertWorkspaceFilesystemEvidence(evidence);
      }
      if (command.stateOwnerPath) {
        assertSandboxStateOwnerPathCurrent(command.stateOwnerPath);
      }
      grant();
    };
    const dir = original.canonical;
    let created = false;
    let stagedPath: string | undefined;
    const publish = async (name: string, content: string | Uint8Array, seed = false) => {
      if (await lstatIfExists(path.join(dir, name), "ENOENT")) {
        assertCurrent();
        return false;
      }
      const root = await fsRoot(dir);
      const bytes = typeof content === "string" ? content : Buffer.from(content);
      try {
        if (seed) {
          await root.write(name, bytes, {
            overwrite: false,
            assertBeforeMutation: assertCurrent,
          });
        } else {
          await root.create(name, bytes, {
            atomic: true,
            durable: "file",
            mkdir: false,
            mode: 0o600,
            assertBeforeMutation: assertCurrent,
          });
        }
        return true;
      } catch (error) {
        if (error instanceof FsSafeError && error.code === "already-exists" && !error.details) {
          return false;
        }
        if (!seed && isHardlinkFallbackError(error instanceof FsSafeError ? error.cause : error)) {
          throw new Error(
            "Workspace filesystem does not support atomic bootstrap publication. Use a workspace on a filesystem with hard-link support.",
            { cause: error },
          );
        }
        throw error;
      }
    };
    switch (operation.kind) {
      case "tool-file": {
        const root = await fsRoot(dir);
        const absolutePath = path.resolve(root.rootReal, operation.relativePath);
        const relative = `./${operation.relativePath}`;
        const effect = operation.effect;
        const assertScope = () => {
          const workspace = resolveHostWorkspaceRoot(
            operation.workspace,
            operation.filePath,
            operation.strictWorkspaceRoot,
          );
          const toRelative =
            operation.boundary === "workspace" ? toRelativeWorkspacePath : toRelativeSandboxPath;
          toRelative(workspace, operation.filePath);
        };
        const assertBeforeMutation = () => {
          grant();
          assertWorkspaceFilesystemEvidence(original);
          if (effect.type !== "mkdir") {
            assertScope();
          }
        };
        if (operation.boundary === "sandbox") {
          assertScope();
        }
        switch (effect.type) {
          case "write":
            await root.write(absolutePath, effect.content, {
              mkdir: operation.boundary === "workspace" ? true : undefined,
              mutationSymlinks: "follow-parents-within-root",
              assertBeforeMutation,
            });
            break;
          case "create":
            await root.create(absolutePath, effect.content, {
              mode: effect.executableBits === undefined ? undefined : 0o600 | effect.executableBits,
              mutationSymlinks: "reject",
              assertBeforeMutation,
            });
            break;
          case "remove":
            await root.remove(relative, { assertBeforeMutation });
            break;
          case "mkdir":
            await root.mkdir(relative, { assertBeforeMutation });
            break;
        }
        break;
      }
      case "mkdir":
        assertCurrent();
        await fs.mkdir(dir, { recursive: true });
        break;
      case "publish":
        created = await publish(operation.name, operation.content);
        break;
      case "seed":
      case "purpose": {
        created = await publish(operation.name, operation.content, operation.kind === "seed");
        if (!created) {
          const existing = await readLocalWorkspaceFileWithGuards({
            filePath: path.join(dir, operation.name),
            workspaceDir: dir,
          });
          assertCurrent();
          if (
            !existing.ok ||
            !Buffer.from(existing.content, "utf8").equals(Buffer.from(operation.content))
          ) {
            throw Object.assign(
              new Error(
                operation.kind === "purpose"
                  ? "Existing AGENTS.md was preserved. Choose a new workspace to seed the approved custom purpose."
                  : existing.ok
                    ? "Existing BOOTSTRAP.md differs from the consented Template bootstrap."
                    : "Existing BOOTSTRAP.md could not be read safely.",
              ),
              { code: "WORKSPACE_BOOTSTRAP_SEED_CONFLICT" },
            );
          }
        }
        break;
      }
      case "remove": {
        const root = await fsRoot(dir);
        await root.remove(operation.name, { force: true, assertBeforeMutation: assertCurrent });
        break;
      }
      case "remove-empty-input": {
        const root = await fsRoot(dir, { symlinks: "reject", assertBeforeMutation: assertCurrent });
        const { directory } = operation;
        const marker = `${directory}/.gitignore`;
        // A completed copy keeps its marker even if cancellation hid the result.
        if (await root.exists(marker)) {
          if (
            (await root.list(directory)).length !== 1 ||
            (await root.readText(marker, { maxBytes: 1024 })) !== STAGED_INPUT_GITIGNORE
          ) {
            break;
          }
          await root.remove(marker);
        }
        for (let name = directory; name !== "."; name = path.posix.dirname(name)) {
          await root.remove(name, { force: true });
        }
        break;
      }
      case "stage-input": {
        const { sourcePath, destination, prepareDirectory, reuseKey, maxBytes } = operation;
        let size: number;
        {
          await using source = await openLocalFileSafely({ filePath: sourcePath });
          size = source.stat.size;
          if (size > maxBytes) {
            throw new FsSafeError(
              "too-large",
              `file exceeds limit of ${maxBytes} bytes (got ${size})`,
            );
          }
        }
        const root = await fsRoot(dir, { assertBeforeMutation: assertCurrent });
        const copyTo = async (target: string) => {
          await root.copyIn(target, sourcePath, {
            clone: size >= 32 * 1024 * 1024 ? "auto" : "never",
            maxBytes,
            mkdir: false,
            overwrite: false,
            signal,
          });
          created = true;
          stagedPath = target;
        };
        if (reuseKey) {
          let digest: Promise<string> | undefined;
          const sourceDigest = () =>
            (digest ??= (async () => {
              await using source = await openLocalFileSafely({ filePath: sourcePath });
              return (await sha256File(source.handle, { maxBytes, signal })).digest;
            })());
          const vacancies: string[] = [];
          for (let attempt = 0; attempt < REUSABLE_INPUT_DIRECTORIES && !stagedPath; attempt += 1) {
            const directory = stagedInputDirectory(
              createHash("sha256")
                .update(JSON.stringify([reuseKey, attempt]))
                .digest("hex"),
            );
            const candidate = `${directory}/${path.posix.basename(destination)}`;
            const state = await readStagedInput({
              root,
              dir,
              stagedPath: candidate,
              size,
              sourceDigest,
              signal,
            });
            if (state === "intact") {
              stagedPath = candidate;
            } else if (state === "missing") {
              vacancies.push(candidate);
            }
          }
          for (const vacancy of vacancies) {
            if (stagedPath) {
              break;
            }
            const owned = await ensureStagedInputDirectory(
              root,
              path.posix.dirname(vacancy),
              signal,
            ).then(
              () => true,
              () => false,
            );
            signal?.throwIfAborted();
            if (!owned) {
              continue;
            }
            try {
              await copyTo(vacancy);
            } catch (error) {
              signal?.throwIfAborted();
              if (!isUnusableStagedInput(error)) {
                throw error;
              }
            }
          }
          if (stagedPath) {
            break;
          }
        }
        if (prepareDirectory) {
          await ensureStagedInputDirectory(root, prepareDirectory, signal);
        }
        await copyTo(destination);
        break;
      }
      case "copy": {
        assertCurrent();
        if (
          !operation.sharedNative ||
          !(await prepareSharedWorkspace(
            dir,
            operation.sharedNative.user?.trim(),
            Boolean(original.root[1]),
            assertCurrent,
          ))
        ) {
          assertCurrent();
          await fs.mkdir(dir, { recursive: true });
        }
        for (const evidence of filesystem) {
          assertWorkspaceFilesystemEvidence(evidence);
        }
        if (operation.seed) {
          for (const name of [
            ...GENERATED_WORKSPACE_BOOTSTRAP_FILENAMES,
            DEFAULT_BOOTSTRAP_FILENAME,
          ]) {
            if (
              await fs.access(path.join(dir, name)).then(
                () => true,
                () => false,
              )
            ) {
              continue;
            }
            const opened = await openRootFile({
              absolutePath: path.join(operation.seed, name),
              rootPath: operation.seed,
              boundaryLabel: "sandbox seed workspace",
            });
            if (!opened.ok) {
              continue;
            }
            let content: string;
            try {
              content = await readWorkspaceBootstrapFile(opened.fd, name);
            } catch (error) {
              if (error instanceof RangeError) {
                log.warn(
                  `Ignoring oversized sandbox seed file ${path.join(operation.seed, name)}: file exceeds the ${workspaceBootstrapFileMaxBytes(name)}-byte limit`,
                );
                continue;
              }
              throw error;
            } finally {
              closeSync(opened.fd);
            }
            await publish(name, content);
          }
        }
        break;
      }
      case "git-init": {
        const { getProcessSupervisor } = await import("../process/supervisor/index.js");
        let refusal: { error: unknown } | undefined;
        try {
          const run = await getProcessSupervisor().spawn({
            mode: "child",
            argv: ["git", "init"],
            cwd: dir,
            timeoutMs: 10_000,
            beforeSpawn: () => {
              try {
                assertCurrent();
              } catch (error) {
                refusal ??= { error };
                throw error;
              }
            },
          });
          try {
            await run.wait();
          } finally {
            await run.waitForExtinction?.();
          }
        } catch {}
        if (refusal) {
          throw refusal.error;
        }
        break;
      }
    }
    for (const evidence of filesystem) {
      assertWorkspaceFilesystemEvidence(evidence);
    }
    return { type: "workspace", created, stagedPath, filesystem };
  } catch (error) {
    return {
      type: "workspace-failed",
      error: encodeNativeWorkerFailure(error),
      ...(error instanceof FsSafeError ? { fsCode: error.code, details: error.details } : {}),
      ...(error instanceof WorkspaceAliasRepointedError
        ? {
            alias: {
              aliasPath: error.aliasPath,
              storedWorkspacePath: error.storedWorkspacePath,
              currentWorkspacePath: error.currentWorkspacePath,
            },
          }
        : {}),
    };
  }
}
