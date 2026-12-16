import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { ComposerAttachmentManifest, DurableComposerDraftAttachment } from "./chat-types.ts";

export function readComposerAttachmentManifest(
  value: unknown,
): ComposerAttachmentManifest | undefined {
  if (
    !isRecord(value) ||
    !isStringArray(value.visible) ||
    (value.original !== undefined && !isStringArray(value.original))
  ) {
    return undefined;
  }
  return { visible: value.visible, original: value.original };
}

export function durableComposerAttachmentId(
  attachment: DurableComposerDraftAttachment,
  index: number,
  writeId: string,
): string {
  return attachment.draftId ?? `legacy:${writeId}:${index}`;
}

export function composerAttachmentIds(manifest: ComposerAttachmentManifest): string[] {
  return [...new Set([...manifest.visible, ...(manifest.original ?? [])])];
}
