import path from "node:path";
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

function repairRequired(relative: string, problem: string, cause: unknown) {
  return Object.assign(
    new Error(
      `Prepared sandbox Node ${problem}. Stop the Gateway and all sandboxes sharing this skills directory, move ${relative} outside it, then restart and resume a sandboxed turn.`,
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
    throw new Error(
      "Prepared sandbox Node is not executable. Restore its execute permissions and retry.",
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
  if (cachedStamp) {
    await using binary = await target.open(nodePath, policy);
    await using notice = await target.open(licensePath, policy);
    if (`${executableStamp(binary)}/${fileStamp(notice)}` === cachedStamp) {
      assertCurrent();
      return { executable: nodePath, stamp: cachedStamp };
    }
  }
  const expected = LINUX_NODE_RUNTIME_TARGETS[arch];
  const executable = await target.read(nodePath, {
    maxBytes: expected.executableBytes,
    ...policy,
  });
  const stamp = executableStamp(executable);
  const license = await target.read(licensePath, {
    maxBytes: 1024 * 1024,
    ...policy,
  });
  try {
    verifySandboxNodePayload({ executable: executable.buffer, license: license.buffer }, arch);
  } catch (error) {
    throw repairRequired(relative, "bytes changed", error);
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
  const generation = sandboxNodeGeneration(arch);
  const relative = `${SANDBOX_NODE_DIRECTORY}/${generation}`;
  try {
    return await verifyExistingSandboxNode(target, arch, assertCurrent);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "not-found")) {
      throw error;
    }
    assertCurrent();
    if (await target.exists(relative)) {
      throw repairRequired(relative, "is incomplete", error);
    }
  }
  const { staging, publish, cleanup } = await createSandboxSkillStage(target, assertCurrent);
  return settleWithCleanup(
    (async () => {
      assertCurrent();
      const payload = await readSandboxNodePayload(
        path.join(packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_NODE_ARCHIVE),
        arch,
      );
      assertCurrent();
      await target.mkdir(SANDBOX_NODE_DIRECTORY);
      await target.mkdir(`${staging}/bin`);
      await target.create(`${staging}/bin/node`, payload.executable, { mode: 0o555 });
      await target.create(`${staging}/LICENSE`, payload.license, { mode: 0o444 });
      assertCurrent();
      await publish(relative);
      assertCurrent();
      return await verifyExistingSandboxNode(target, arch, assertCurrent);
    })(),
    cleanup,
    "Sandbox runtime preparation and retirement both failed.",
  );
}
