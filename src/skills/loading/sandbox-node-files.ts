import { randomUUID } from "node:crypto";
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
  const payload = await readSandboxNodePayload(
    path.join(packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_NODE_ARCHIVE),
    arch,
  );
  assertCurrent();
  const temporary = `${SANDBOX_NODE_DIRECTORY}/.prepare-${randomUUID()}`;
  await target.mkdir(`${temporary}/bin`);
  return settleWithCleanup(
    (async () => {
      await target.create(`${temporary}/bin/node`, payload.executable, { mode: 0o555 });
      await target.create(`${temporary}/LICENSE`, payload.license, { mode: 0o444 });
      assertCurrent();
      await target.move(temporary, relative);
      assertCurrent();
      await verifyExistingSandboxNode(target, arch, assertCurrent);
      assertCurrent();
      return `${relative}/bin/node`;
    })(),
    () => target.remove(temporary, { recursive: true, force: true }),
    "Sandbox runtime preparation and retirement both failed.",
  );
}
