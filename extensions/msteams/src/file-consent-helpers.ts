import crypto from "node:crypto";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { buildFileConsentCard } from "./file-consent.js";
import { storePendingUploadFs, type PendingUpload } from "./pending-uploads-fs.js";

const FILE_CONSENT_THRESHOLD_BYTES = 4 * 1024 * 1024;

export async function prepareFileConsentActivity(params: {
  media: Pick<PendingUpload, "buffer" | "filename" | "contentType">;
  conversationId: string;
  description?: string;
}) {
  const { media, conversationId, description } = params;
  const uploadId = crypto.randomUUID();
  await storePendingUploadFs({
    id: uploadId,
    buffer: media.buffer,
    filename: media.filename,
    contentType: media.contentType,
    conversationId,
  });

  const consentCard = buildFileConsentCard({
    filename: media.filename,
    description: description || `File: ${media.filename}`,
    sizeInBytes: media.buffer.length,
    context: { uploadId },
  });
  const activity: Record<string, unknown> = {
    type: "message",
    attachments: [consentCard],
  };
  return { activity, uploadId };
}

export function requiresFileConsent(params: {
  conversationType: string | undefined;
  contentType: string | undefined;
  bufferSize: number;
}): boolean {
  const isPersonal = normalizeOptionalLowercaseString(params.conversationType) === "personal";
  const isImage = params.contentType?.startsWith("image/") ?? false;
  const isLargeFile = params.bufferSize >= FILE_CONSENT_THRESHOLD_BYTES;
  return isPersonal && (isLargeFile || !isImage);
}
