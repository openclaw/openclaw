import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  sessionsView: {
    renamePermissionDenied: "You need write access to rename this session.",
    iconPermissionDenied: "You need write access to change this session’s appearance.",
    colorPermissionDenied: "You don’t have permission to change this session’s color.",
    communicationPermissionDenied:
      "You need Gateway write access to change how this session exchanges messages with other sessions.",
    moveUnderPermissionDenied: "You need write access to move this session under another session.",
    promotePermissionDenied: "You need write access to move this session to the top level.",
    readStatusPermissionDenied: "You need session write access to mark sessions as read or unread.",
    involvementPermissionDenied:
      "You need read access to show or hide this session in Involving me.",
    moveGroupPermissionDenied:
      "You need Gateway write access to move sessions into or out of groups.",
    createGroupPermissionDenied: "You don’t have permission to create a group.",
    archivePermissionDenied: "You need write access to archive this session.",
    restorePermissionDenied: "You need write access to restore this session.",
    archiveBatchPermissionDenied: "You need write access to archive the selected sessions.",
    restoreBatchPermissionDenied: "You need write access to restore the selected sessions.",
    snoozePermissionDenied: "You need write access to snooze this session.",
    wakePermissionDenied: "You need write access to wake this session.",
    deletePermissionDenied: "You don’t have permission to delete this session.",
    deleteBatchPermissionDenied: "You don’t have permission to delete these sessions.",
    forkPermissionDenied:
      "You don’t have permission to fork this session or create a child session.",
    stopWorkerPermissionDenied: "You need Gateway write access to stop this session on its device.",
    assignPermissionDenied: "You need Gateway write access to assign this session.",
  },
} satisfies TranslationMap;

export const registerSessionMenuPermissionsEnglish = Object.assign(
  () => {
    Object.assign(en.sessionsView, catalog.sessionsView);
  },
  { catalog },
);
