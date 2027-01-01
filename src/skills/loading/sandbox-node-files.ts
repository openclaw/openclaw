import path from "node:path";
import type { Root } from "@openclaw/fs-safe/root";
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
  sandboxNodeGeneration,
} from "../../shared/sandbox-node-runtime.js";
import { createSandboxSkillStage } from "./sandbox-skill-stage.js";

export async function verifyExistingSandboxNode(
  target: Root,
  arch: LinuxNodeRuntimeArch,
  assertCurrent: () => void,
): Promise<string> {
  const relative = `${SANDBOX_NODE_DIRECTORY}/${sandboxNodeGeneration(arch)}`;
  const expected = LINUX_NODE_RUNTIME_TARGETS[arch];
  const executable = await target.read(`${relative}/bin/node`, {
    maxBytes: expected.executableBytes,
    hardlinks: "reject",
    symlinks: "reject",
  });
  const license = await target.read(`${relative}/LICENSE`, {
    maxBytes: 1024 * 1024,
    hardlinks: "reject",
    symlinks: "reject",
  });
  try {
    verifySandboxNodePayload({ executable: executable.buffer, license: license.buffer }, arch);
  } catch (error) {
    throw new Error(
      "Prepared sandbox Node bytes changed; recreate this sandbox after preserving its data.",
      { cause: error },
    );
  }
  assertCurrent();
  return `${relative}/bin/node`;
}

export async function stageSandboxNode(
  target: Root,
  packageRoot: string,
  arch: LinuxNodeRuntimeArch,
  assertCurrent: () => void,
): Promise<string> {
  const generation = sandboxNodeGeneration(arch);
  const relative = `${SANDBOX_NODE_DIRECTORY}/${generation}`;
  try {
    await verifyExistingSandboxNode(target, arch, assertCurrent);
    assertCurrent();
    return `${relative}/bin/node`;
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "not-found")) {
      throw error;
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
      await verifyExistingSandboxNode(target, arch, assertCurrent);
      assertCurrent();
      return `${relative}/bin/node`;
    })(),
    cleanup,
    "Sandbox runtime preparation and retirement both failed.",
  );
}
