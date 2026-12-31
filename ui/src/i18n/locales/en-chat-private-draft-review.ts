import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    queue: {
      pausedTitle: "Paused message",
      pausedDescription:
        "Stop paused this message in {conversation}. Copy the text or download the files before discarding it. Other queued messages won’t be discarded.",
      memoryOnlyTitle: "Unsent pending message",
      memoryOnlyDescription:
        "This pending message stays only in this tab. Copy its text or download its attachments before discarding the local copy to refresh. Discarding does not cancel a message already received by the Gateway.",
      memoryOnlyText: "Message text",
      memoryOnlyDiscard: "Discard local copy and refresh",
      memoryOnlyChanged:
        "This message changed or is being edited. It hasn’t been discarded. Review it again before refreshing.",
    },
    privateDraftReload: {
      title: "Unsent Incognito draft",
      description:
        "This draft stays only in this tab. Copy its text or download its attachments before discarding it to refresh. Keeping this tab open leaves the draft unchanged.",
      text: "Draft text",
      copy: "Copy text",
      goal: "This draft includes an unsent goal change.",
      reading:
        "Some attachments are still being read. Keep this tab open, then review the draft again when they finish.",
      copyFailed: "Couldn’t copy the text. Select it in the text field and copy it manually.",
      attachmentUnavailable:
        "This attachment is no longer available to download. Keep the draft open and recover the original file before discarding it.",
      download: "Download {name}",
      discard: "Discard this draft and refresh",
      keep: "Keep in this tab",
    },
  },
} satisfies TranslationMap;

export const registerChatPrivateDraftReviewEnglish = Object.assign(
  () => mergeCatalog(en, catalog),
  { catalog },
);
