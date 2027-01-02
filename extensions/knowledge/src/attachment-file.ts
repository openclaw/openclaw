import { createHash } from "node:crypto";
import { closeSync, fstatSync, type Stats } from "node:fs";
import path from "node:path";
import { readFileWindowFullySync } from "@openclaw/fs-safe/advanced";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { Check } from "typebox/value";
import { attachmentWorkspace } from "./access.js";
import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachFileInput,
  type AttachInput,
  type AttachOutput,
} from "./attachment-contract.js";
import { evidencePassageReader, type inspectEvidence, withEvidenceFile } from "./evidence-files.js";
import { Evidence } from "./model.js";
import { publicationRequestId } from "./publication-request-id.js";
import {
  REMEMBER_QUOTE_FILENAME,
  REMEMBER_EXCERPT_MAX_BYTES,
  type RememberInput,
} from "./remember-contract.js";
import { expandEvidence } from "./source-descriptors.js";
import { matchSavedPassage } from "./source-freshness.js";
import { readSourceDescriptor } from "./source-records.js";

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

async function withWorkspaceFile<T>(
  workspace: string | undefined,
  relative: string,
  use: (fd: number, stat: Stats, filePath: string) => Promise<T>,
): Promise<T> {
  if (!workspace) {
    throw new Error(
      "File attachment requires a host workspace. Use knowledge_attach for sandbox files.",
    );
  }
  const { describeRootFileOpenFailure, isPathInside, openRootFile } =
    await import("openclaw/plugin-sdk/file-access-runtime");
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

async function attachOpenedFile(
  input: AttachFileInput,
  fd: number,
  stat: Stats,
  current: () => void,
  attach: (chunk: AttachInput) => Promise<AttachOutput>,
): Promise<AttachOutput> {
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

export async function retainRememberDocument(
  document: Exclude<RememberInput["attribution"], string>,
  excerpt: string,
  root: string,
  workspace: string | undefined,
  current: () => void,
  attach: (chunk: AttachInput) => Promise<AttachOutput>,
  quoteOnly: boolean,
  isSavedQuote: (artifact: string) => boolean,
) {
  const range = { start_line: document.start_line, end_line: document.end_line };
  const quote = excerpt.replace(/\r\n/g, "\n");
  const result = (original: Evidence, passage: ReturnType<typeof inspectEvidence>) => ({
    evidence: {
      ...original,
      ...range,
      attribution:
        original.filename === REMEMBER_QUOTE_FILENAME &&
        original.attribution?.startsWith("Document: ") &&
        isSavedQuote(original.path)
          ? original.attribution
          : `Document: ${original.filename ?? path.basename(original.path)}`,
      ...(Check(Evidence.properties.quote, quote) ? { quote } : {}),
    },
    passage: passage.excerptTruncated ? undefined : passage.excerpt,
  });
  const match = matchSavedPassage(quote);
  const read = (evidence: Parameters<typeof evidencePassageReader>[0]) =>
    evidencePassageReader(evidence, REMEMBER_EXCERPT_MAX_BYTES, undefined, match);
  if ("source" in document) {
    const original = expandEvidence(document, (file) => readSourceDescriptor(root, file));
    return result(original, withEvidenceFile(root, original.path, read({ ...original, quote })));
  }
  current();
  const filename = path.basename(document.filePath);
  const readPassage = read({
    ...range,
    path: document.filePath,
    filename,
    quote,
    sha256: document.sha256 ?? null,
  });
  return withWorkspaceFile(workspace, document.filePath, async (fd, stat, filePath) => {
    const passage = readPassage(fd, stat.size);
    if (quoteOnly) {
      return {
        attribution: `Document: ${filename}`,
        lines: passage.excerptTruncated ? undefined : passage.excerpt,
      };
    }
    const upload = await attachOpenedFile(
      {
        filePath: document.filePath,
        filename,
        sha256: passage.sha256,
        requestId: publicationRequestId(
          JSON.stringify(["remember-file", filePath, passage.sha256]),
        ),
        attribution: `Document: ${filename}`,
      },
      fd,
      stat,
      current,
      attach,
    );
    if (!upload.evidence) {
      throw new Error("The original file was not retained.");
    }
    return result(upload.evidence, passage);
  });
}
