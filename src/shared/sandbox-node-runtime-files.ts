import { createHash } from "node:crypto";
import { readArchiveEntry } from "@openclaw/fs-safe/archive";
import {
  NODE_RUNTIME_LICENSE_SHA256,
  LINUX_NODE_RUNTIME_TARGETS,
  type LinuxNodeRuntimeArch,
} from "./node-runtime-release.js";

export async function readSandboxNodePayload(
  archivePath: string,
  arch: LinuxNodeRuntimeArch,
): Promise<{ executable: Buffer; license: Buffer }> {
  const target = LINUX_NODE_RUNTIME_TARGETS[arch];
  const executable = await readArchiveEntry(archivePath, `${arch}/bin/node`, {
    maxBytes: target.executableBytes,
  });
  const license = await readArchiveEntry(archivePath, "LICENSE", {
    maxBytes: 1024 * 1024,
  });
  verifySandboxNodePayload({ executable, license }, arch);
  return { executable, license };
}

export function verifySandboxNodePayload(
  payload: { executable: Uint8Array; license: Uint8Array },
  arch: LinuxNodeRuntimeArch,
): void {
  const target = LINUX_NODE_RUNTIME_TARGETS[arch];
  const { executable, license } = payload;
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  if (
    executable.length !== target.executableBytes ||
    digest(executable) !== target.executableSha256 ||
    digest(license) !== NODE_RUNTIME_LICENSE_SHA256
  ) {
    throw new Error(`Sandbox Node ${arch} payload does not match its source pin.`);
  }
}
