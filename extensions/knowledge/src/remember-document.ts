import path from "node:path";
import { Check } from "typebox/value";
import type { AttachInput, AttachOutput } from "./attachment-contract.js";
import { evidencePassageReader, inspectEvidence } from "./evidence-files.js";
import { Evidence } from "./model.js";
import { publicationRequestId } from "./publication-request-id.js";
import { REMEMBER_EXCERPT_MAX_BYTES, type RememberInput } from "./remember-contract.js";
import { expandEvidence } from "./source-descriptors.js";
import { readSourceDescriptor } from "./source-records.js";

export async function retainRememberDocument(
  document: Exclude<RememberInput["attribution"], string>,
  excerpt: string,
  root: string,
  workspace: string | undefined,
  current: () => void,
  attach: (chunk: AttachInput) => Promise<AttachOutput>,
) {
  const range = { start_line: document.start_line, end_line: document.end_line };
  const quote = excerpt.replace(/\r\n/g, "\n");
  const result = (original: Evidence, passage: ReturnType<typeof inspectEvidence>) => ({
    evidence: {
      ...original,
      ...range,
      attribution: `Document: ${original.filename ?? path.basename(original.path)}`,
      ...(Check(Evidence.properties.quote, quote) ? { quote } : {}),
    },
    passage: passage.excerptTruncated ? undefined : passage.excerpt,
  });
  if ("source" in document) {
    const original = expandEvidence(document, (file) => readSourceDescriptor(root, file));
    return result(
      original,
      inspectEvidence(root, { ...original, quote }, REMEMBER_EXCERPT_MAX_BYTES),
    );
  }
  current();
  const { attachOpenedFile, withWorkspaceFile } = await import("./attachment-file.js");
  const filename = path.basename(document.filePath);
  const readPassage = evidencePassageReader(
    {
      ...range,
      path: document.filePath,
      filename,
      quote,
      sha256: document.sha256 ?? null,
    },
    REMEMBER_EXCERPT_MAX_BYTES,
  );
  return withWorkspaceFile(workspace, document.filePath, async (fd, stat, filePath) => {
    const passage = readPassage(fd, stat.size);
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
