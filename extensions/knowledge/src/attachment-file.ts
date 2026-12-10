import { createHash } from "node:crypto";
import { closeSync, fstatSync, type Stats } from "node:fs";
import path from "node:path";
import { readFileWindowFullySync } from "@openclaw/fs-safe/advanced";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import {
  describeRootFileOpenFailure,
  isPathInside,
  openRootFile,
} from "openclaw/plugin-sdk/file-access-runtime";
import { attachmentWorkspace } from "./access.js";
import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachFileInput,
  type AttachInput,
  type AttachOutput,
} from "./attachment-contract.js";

/** Stream one host-workspace original through the existing durable upload owner. */
export async function attachWorkspaceFile(
  input: AttachFileInput,
  context: FeatureInvocationContext,
  assertCurrent: () => void,
  attach: (chunk: AttachInput) => Promise<AttachOutput>,
): Promise<AttachOutput> {
  if (context.source !== "tool") {
    throw new Error("Workspace file attachment is available only to agent tools.");
  }
  const current = () => {
    context.signal?.throwIfAborted();
    assertCurrent();
  };
  current();
  return withWorkspaceFile(attachmentWorkspace(context.tool), input.filePath, (fd, stat) =>
    attachOpenedFile(input, fd, stat, current, attach),
  );
}

export async function withWorkspaceFile<T>(
  workspace: string | undefined,
  relative: string,
  use: (fd: number, stat: Stats, filePath: string) => Promise<T>,
): Promise<T> {
  if (!workspace) {
    throw new Error(
      "File attachment requires a host workspace. Use knowledge_attach for sandbox files.",
    );
  }
  const filePath = path.resolve(workspace, relative);
  if (!isPathInside(workspace, filePath)) {
    throw new Error(
      `Source file is outside the authorized workspace: ${workspace}. Choose a file inside this workspace.`,
    );
  }
  const opened = await openRootFile({
    rootPath: workspace,
    absolutePath: filePath,
    boundaryLabel: "Knowledge source workspace",
    rejectSymlinks: true,
    rejectHardlinks: true,
  });
  if (!opened.ok) {
    throw new Error(
      `${describeRootFileOpenFailure({
        failure: opened,
        subject: "Source file",
        boundaryLabel: "the authorized workspace",
        filePath,
      })}. Authorized workspace: ${workspace}`,
    );
  }
  try {
    return await use(opened.fd, opened.stat, filePath);
  } finally {
    closeSync(opened.fd);
  }
}

export async function attachOpenedFile(
  input: AttachFileInput,
  fd: number,
  stat: Stats,
  current: () => void,
  attach: (chunk: AttachInput) => Promise<AttachOutput>,
): Promise<AttachOutput> {
  // Pin one descriptor and use deterministic windows so exact retries replay chunks.
  const { filePath: _filePath, sha256, ...metadata } = input;
  const digest = createHash("sha256");
  let offset = 0;
  let completed: AttachOutput | undefined;
  while (offset < stat.size) {
    current();
    const bytes = Buffer.alloc(Math.min(ATTACHMENT_CHUNK_BYTES, stat.size - offset));
    const read = readFileWindowFullySync(fd, bytes, offset);
    if (read !== bytes.length) {
      throw new Error("Source file changed during attachment; no complete receipt was created.");
    }
    digest.update(bytes);
    current();
    if (!completed) {
      const receipt = await attach({
        ...metadata,
        offset,
        data: bytes.toString("base64"),
        final: false,
      });
      if (receipt.state === "complete") {
        completed = receipt;
      }
    }
    offset += bytes.length;
  }
  // Only finalize after the complete source matches the caller-observed hash.
  // A final empty chunk also makes empty files and completed retries identical.
  current();
  const after = fstatSync(fd);
  if (
    after.size !== stat.size ||
    after.mtimeMs !== stat.mtimeMs ||
    after.ctimeMs !== stat.ctimeMs ||
    digest.digest("hex") !== sha256 ||
    (completed && completed.evidence?.sha256 !== sha256)
  ) {
    throw new Error(
      "Source file changed or SHA-256 does not match; no complete receipt was created.",
    );
  }
  current();
  return completed ?? (await attach({ ...metadata, offset, data: "", final: true }));
}
