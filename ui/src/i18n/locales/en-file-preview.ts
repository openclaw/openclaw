import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    detailPanel: {
      sameOrigin: "File downloads require a same-origin Gateway connection.",
      invalidUrl: "This page can’t use the file’s download link.",
      unavailable: "Couldn’t load this view",
      attachmentOffline:
        "OpenClaw isn’t connected to the Gateway. Open the attachment again once you’re connected.",
      attachmentUnavailable:
        "This attachment isn’t available in this session. If you can reply, ask for a new copy here.",
      outsideSessionBoundary: "This file is outside {session}’s workspace, so you can’t open it.",
      reloadBlocked:
        "This page can’t reload while you have unsaved file edits. Select Review file drafts.",
      draftRecovery: {
        review: "Review file drafts",
      },
    },
  },
  filePreview: {
    skill: {
      title: "Skill file preview",
      source: "Skill source",
      open: "Open full file",
      openTooltip: "Open file",
      loading: "Loading skill file…",
      unavailable: "Couldn’t load the skill preview",
      unavailableHint: "The skill may have moved or is not installed for this agent.",
      lines: "L1–{count} / {total}",
    },
    copyFile: "Copy file",
  },
} satisfies TranslationMap;

export const registerFilePreviewEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
