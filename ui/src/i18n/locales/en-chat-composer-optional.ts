import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { registerChatComposerEnglish } from "./en-chat-composer.ts";
import { en } from "./en.ts";

const shared = registerChatComposerEnglish.catalog.chat.privateDraftReload;
const catalog = {
  chat: {
    composer: {
      proposal: {
        use: "Use",
        dismiss: "Dismiss",
        dismissKey: "Esc",
        useKey: "Tab",
        undo: "Undo",
        notSent: "not sent",
        replacesDraft: "replaces your draft · not sent",
        accepted: "Draft replaced",
        available:
          "{title}. Press Tab to use it, or Escape to dismiss. It won’t be sent automatically.",
        unavailable:
          "This composer can’t show suggested drafts. Switch back to the built-in composer and try again.",
      },
      task: {
        cancel: "Cancel",
        starting: "Starting",
        failedTitle: "Couldn’t finish",
        draftUnchanged: "your draft is unchanged",
        retry: "Try again",
        working: "{title}. Your draft won’t change until you choose.",
        failed: "{title} couldn’t finish. Your draft is unchanged.",
      },
    },
    privateDraftReload: {
      blocked: shared.blocked,
      review: shared.review,
      title: "Unsent Incognito draft",
      description:
        "This draft stays only in this tab. Copy its text or download its attachments before discarding it to refresh. Keeping this tab open leaves the draft unchanged.",
      text: "Draft text",
      copy: "Copy text",
      goal: "This draft includes an unsent goal change.",
      reading:
        "Some attachments are still being read. Keep this tab open, then review the draft again when they finish.",
      changed: shared.changed,
      copyFailed: "Couldn’t copy the text. Select it in the text field and copy it manually.",
      attachmentUnavailable:
        "This attachment is no longer available to download. Keep the draft open and recover the original file before discarding it.",
      download: "Download {name}",
      discard: "Discard this draft and refresh",
      keep: "Keep in this tab",
      unavailable: shared.unavailable,
    },
  },
} satisfies TranslationMap;

export const registerChatComposerOptionalEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
