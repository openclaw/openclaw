import { createHash } from "node:crypto";
import path from "node:path";
import { FsSafeError } from "../infra/fs-safe.js";
import { resolveStagedInputMaxBytes } from "../media/configured-max-bytes.js";
import { readLocalMediaFile } from "../media/local-media-access.js";
import { resolveMediaReferenceLocalPath } from "../media/media-reference.js";
import {
  ensureStagedInputDirectory,
  stagedInputDirectory,
  stagedInputFileName,
} from "../media/staged-inputs.js";
import { getMediaDir } from "../media/store.js";
import { formatMediaSize } from "../media/store.shared.js";
import { resolveMediaFactLocalRef } from "./embedded-agent-runner/run/images.media-refs.js";
import type { createWorkspaceAttachmentPreparer } from "./workspace-attachment-preparer.js";

type Preparer = ReturnType<typeof createWorkspaceAttachmentPreparer>;

/** Prepare only admitted input files; canonical references remain on Gateway. */
export async function prepareWorkspaceAttachments(
  params: Parameters<typeof createWorkspaceAttachmentPreparer>[0] & {
    turn: Parameters<Preparer>[0];
    assertCurrent: () => void;
  },
): Promise<string | undefined> {
  const { turn } = params;
  const signal = AbortSignal.any([
    AbortSignal.timeout(turn.timeoutMs),
    ...(turn.abortSignal ? [turn.abortSignal] : []),
  ]);
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertCurrent();
  };
  const bridge = params.createBridge(assertCurrent, signal);
  const root = {
    async exists(filePath: string) {
      assertCurrent();
      const stat = await bridge.stat({ filePath, signal });
      assertCurrent();
      return stat !== null;
    },
    async readText(filePath: string, { maxBytes }: { maxBytes: number }) {
      assertCurrent();
      const data = await bridge.readFile({ filePath, maxBytes, signal });
      assertCurrent();
      return data.toString("utf8");
    },
    async create(filePath: string, data: string) {
      assertCurrent();
      const result = await bridge.createFileExclusive({ filePath, data, mkdir: true, signal });
      assertCurrent();
      if (result === "exists" && (await root.readText(filePath, { maxBytes: 1024 })) !== data) {
        throw new Error("Input staging directory is not owned by OpenClaw");
      }
    },
  };
  const paths = new Map<string, string>();
  const unavailable: string[] = [];
  for (const fact of turn.media ?? []) {
    assertCurrent();
    const ref = resolveMediaFactLocalRef(fact);
    if (!ref) {
      continue;
    }
    const source = await resolveMediaReferenceLocalPath(ref.resolved);
    assertCurrent();
    if (!path.isAbsolute(source)) {
      throw new Error("Attachment source must be a managed reference or an absolute media path");
    }
    if (paths.has(source)) {
      continue;
    }
    // Inbound store and channel remote-cache only, not arbitrary workspace files.
    const maxBytes = resolveStagedInputMaxBytes(turn.config ?? {});
    let data: Buffer;
    try {
      data = await readLocalMediaFile(source, [getMediaDir()], { maxBytes });
    } catch (error) {
      const sizeBytes =
        error instanceof FsSafeError && error.code === "too-large"
          ? error.details?.sizeBytes
          : undefined;
      if (turn.requirePreparation || typeof sizeBytes !== "number") {
        throw error;
      }
      paths.set(source, "");
      unavailable.push(
        `[media unavailable: ${path.basename(fact.fileName?.trim() || source)} (${formatMediaSize(sizeBytes)}) is larger than the ${formatMediaSize(maxBytes)} limit for files copied to a remote workspace; an operator can raise agents.defaults.mediaMaxMb]`,
      );
      continue;
    }
    assertCurrent();
    const directory = stagedInputDirectory(createHash("sha256").update(source).digest("hex"));
    await ensureStagedInputDirectory(root, directory, signal);
    assertCurrent();
    const filePath = path.posix.join(directory, stagedInputFileName(path.basename(source)));
    await bridge.createFileExclusive({ filePath, data, mkdir: false, signal });
    assertCurrent();
    const stat = await bridge.stat({ filePath, signal });
    assertCurrent();
    if (stat?.type !== "file") {
      throw new Error("Prepared attachment is not a regular file");
    }
    const remotePath = path.posix.isAbsolute(params.remoteRoot)
      ? path.posix.join(params.remoteRoot, filePath)
      : path.win32.join(params.remoteRoot, ...filePath.split("/"));
    paths.set(source, remotePath);
  }
  assertCurrent();
  const lines = [
    ...[...paths.values()].filter(Boolean).map((file) => `[media attached: ${file}]`),
    ...unavailable,
  ];
  return lines.length ? lines.join("\n") : undefined;
}
