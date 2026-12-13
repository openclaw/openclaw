import type { SessionFilesDisplay } from "../../../app/settings-contract.ts";
import { resolveAttachmentFileIcon } from "./chat-attachment-file-icon.ts";
import type { WorkspaceCatalogFile } from "./chat-session-workspace-catalog.ts";
import type { TranscriptAttachmentEntry } from "./chat-sidebar-content-types.ts";
import { representedArtifactIds } from "./chat-transcript-attachments.ts";

export type SessionFileEntry =
  | { kind: "file"; key: string; file: WorkspaceCatalogFile }
  | { kind: "attachment"; key: string; entry: TranscriptAttachmentEntry };

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function entryName(entry: SessionFileEntry): string {
  return entry.kind === "file" ? entry.file.name : entry.entry.label;
}

function entryTypeKey(entry: SessionFileEntry): string {
  if (entry.kind === "attachment" && entry.entry.kind === "image") {
    return "image";
  }
  const mimeType = entry.kind === "file" ? entry.file.mimeType : entry.entry.mimeType;
  return resolveAttachmentFileIcon(entryName(entry), mimeType).family;
}

function entryTime(entry: SessionFileEntry): number | undefined {
  return entry.kind === "file" ? entry.file.updatedAtMs : entry.entry.timestamp;
}

export function orderSessionFiles(
  files: readonly WorkspaceCatalogFile[],
  attachments: readonly TranscriptAttachmentEntry[],
  sort: SessionFilesDisplay["sort"],
): SessionFileEntry[] {
  const represented = representedArtifactIds(attachments);
  const entries: SessionFileEntry[] = [
    ...files
      .filter((file) => !file.artifactId || !represented.has(file.artifactId))
      .map((file): SessionFileEntry => ({ kind: "file", key: file.key, file })),
    ...attachments.map((entry): SessionFileEntry => ({
      kind: "attachment",
      key: entry.key,
      entry,
    })),
  ];
  switch (sort) {
    case "date":
      return entries.toSorted(
        (left, right) =>
          (entryTime(right) ?? Number.NEGATIVE_INFINITY) -
          (entryTime(left) ?? Number.NEGATIVE_INFINITY),
      );
    case "name":
      return entries.toSorted((left, right) =>
        nameCollator.compare(entryName(left), entryName(right)),
      );
    case "type":
      return entries.toSorted(
        (left, right) =>
          entryTypeKey(left).localeCompare(entryTypeKey(right)) ||
          nameCollator.compare(entryName(left), entryName(right)),
      );
    default:
      return entries;
  }
}
