import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    attachments: {
      chooseLinkedFile: "Browse Files to choose “{path}”. This attachment stays open.",
      textPreviewUnavailable:
        "Could not preview this file. Text previews require UTF-8 files up to 256 KiB. Download it to read the full file.",
      htmlPreviewUnavailable:
        "Could not preview this HTML file. HTML previews require UTF-8 files up to 2 MiB. Download it to read the full file.",
      compressToFit: "Compress to fit",
      retryCompression: "Retry compression",
      retryCompressionForAttachment: "{action} for attachment {position} of {count}: {name}",
      compressionHint: "Compress a smaller copy on this device. The original is unchanged.",
      compressing: "Compressing · {progress}%",
    },
  },
} satisfies TranslationMap;

export const registerChatAttachmentPreviewEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
