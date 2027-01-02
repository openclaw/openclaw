import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type { OpenResult, Root } from "@openclaw/fs-safe/root";
import { hasErrnoCode } from "../../infra/errno.js";
import { settleWithCleanup } from "../../infra/error-graph-internal.js";
import {
  LINUX_NODE_RUNTIME_TARGETS,
  type LinuxNodeRuntimeArch,
} from "../../shared/node-runtime-release.js";
import {
  readSandboxNodePayload,
  verifySandboxNodePayload,
} from "../../shared/sandbox-node-runtime-files.js";
import {
  SANDBOX_NODE_ASSETS,
  SANDBOX_NODE_ARCHIVE,
  SANDBOX_NODE_DIRECTORY,
  SANDBOX_NODE_REPAIR_REQUIRED,
  sandboxNodeExecutable,
  sandboxNodeGeneration,
  type VerifiedSandboxNode,
} from "../../shared/sandbox-node-runtime.js";
import { createSandboxSkillStage } from "./sandbox-skill-stage.js";

function repairRequired(
  relative: string,
  problem: "incomplete" | "changed" | "unreadable",
  cause: unknown,
) {
  return Object.assign(
    new Error(
      `Node ${problem}. Stop Gateway and guests. Move ${relative} out of skills. Restart, retry.`,
      { cause },
    ),
    { code: SANDBOX_NODE_REPAIR_REQUIRED },
  );
}

function fileStamp({ exactIdentity, stat }: Pick<OpenResult, "exactIdentity" | "stat">) {
  return [
    exactIdentity.dev,
    exactIdentity.ino,
    stat.size,
    stat.mode,
    stat.ctimeMs,
    stat.mtimeMs,
  ].join(":");
}

function executableStamp(file: Pick<OpenResult, "exactIdentity" | "stat">) {
  if (process.platform !== "win32" && (file.stat.mode & 0o111) === 0) {
    throw Object.assign(
      new Error(
        "Prepared sandbox Node is not executable. Restore its execute permissions and retry.",
      ),
      { code: SANDBOX_NODE_REPAIR_REQUIRED },
    );
  }
  return fileStamp(file);
}

export async function verifyExistingSandboxNode(
  target: Root,
  arch: LinuxNodeRuntimeArch,
  assertCurrent: () => void,
  cachedStamp?: string,
): Promise<VerifiedSandboxNode> {
  const relative = `${SANDBOX_NODE_DIRECTORY}/${sandboxNodeGeneration(arch)}`;
  const nodePath = sandboxNodeExecutable(arch);
  const licensePath = `${relative}/LICENSE`;
  const policy = { hardlinks: "reject", symlinks: "reject" } as const;
  const refuse = (error: unknown): never => {
    if (
      hasErrnoCode(error, "EACCES") ||
      hasErrnoCode(error, "EPERM") ||
      (error instanceof FsSafeError && error.code === "permission-denied")
    ) {
      throw repairRequired(relative, "unreadable", error);
    }
    if (
      error instanceof FsSafeError &&
      ["hardlink", "symlink", "not-file", "too-large"].includes(error.code)
    ) {
      throw repairRequired(relative, "changed", error);
    }
    throw error;
  };
  if (cachedStamp) {
    await using binary = await target.open(nodePath, policy).catch(refuse);
    await using notice = await target.open(licensePath, policy).catch(refuse);
    if (`${executableStamp(binary)}/${fileStamp(notice)}` === cachedStamp) {
      assertCurrent();
      return { executable: nodePath, stamp: cachedStamp };
    }
  }
  const expected = LINUX_NODE_RUNTIME_TARGETS[arch];
  const read = (file: string, maxBytes: number) =>
    target.read(file, { maxBytes, ...policy }).catch(refuse);
  const executable = await read(nodePath, expected.executableBytes);
  const stamp = executableStamp(executable);
  const license = await read(licensePath, 1024 * 1024);
  try {
    verifySandboxNodePayload({ executable: executable.buffer, license: license.buffer }, arch);
  } catch (error) {
    throw repairRequired(relative, "changed", error);
  }
  assertCurrent();
  return { executable: nodePath, stamp: `${stamp}/${fileStamp(license)}` };
}

export async function stageSandboxNode(
  target: Root,
  packageRoot: string,
  arch: LinuxNodeRuntimeArch,
  assertCurrent: () => void,
): Promise<VerifiedSandboxNode> {
  const relative = `${SANDBOX_NODE_DIRECTORY}/${sandboxNodeGeneration(arch)}`;
  if (await target.exists(relative)) {
    try {
      return await verifyExistingSandboxNode(target, arch, assertCurrent);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "not-found")) {
        throw repairRequired(relative, "incomplete", error);
      }
      throw error;
    }
  }
  assertCurrent();
  const payload = await readSandboxNodePayload(
    path.join(packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_NODE_ARCHIVE),
    arch,
  );
  assertCurrent();
  await target.mkdir(SANDBOX_NODE_DIRECTORY, { mutationSymlinks: "reject" });
  const { create, publish, cleanup } = await createSandboxSkillStage(
    target,
    relative,
    assertCurrent,
  );
  return settleWithCleanup(
    (async () => {
      assertCurrent();
      await create("LICENSE", payload.license, 0o444);
      await create("bin/node", payload.executable, 0o555);
      await publish();
      assertCurrent();
      return await verifyExistingSandboxNode(target, arch, assertCurrent);
    })(),
    cleanup,
    "Sandbox runtime preparation and retirement both failed.",
  );
}
