import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Session links and catalog menus are shared with New Session and dashboard routes.
const enSessionNavigation = {
  chat: {
    catalog: {
      remoteViewOnly: "This session is on a paired device and is view-only.",
      unsupportedViewOnly: "This external session source is view-only.",
      sourceHandoffRequired:
        "This is a read-only snapshot. Its authenticated original publisher must run the handoff command from the original conversation before you can continue here.",
      sessionMenu: "External session actions",
      openOriginal: "Open original",
      originalUnavailable:
        "Open original requires a supported paired node, approved link command, and a configured Control UI address. Outbound Gateway sources do not support it.",
      openInOpenClaw: "Open in OpenClaw",
      importToOpenClaw: "Import to OpenClaw",
      importComplete: "Imported {count} chat items.",
      importUnchanged: "The imported chat is up to date.",
      importIncomplete: "Imported {count} chat items. Older history exceeded the import limit.",
      openImportedSession: "Open imported session",
      openInTerminal: "Open in terminal",
      deleteSession: "Delete",
      deleteSessionTitle: "Delete this external session?",
      deleteSessionConfirm:
        "Make sure it isn’t in use elsewhere. Beamed sessions are deleted permanently. Sessions kept by another tool, such as Codex, are archived there and may be restorable.",
      terminalUnavailable:
        "You can’t open this session in a terminal from this menu. Choose Open in OpenClaw instead.",
    },
    sessionSuggestions: {
      suggest: "Suggest",
      suggestMessage: "Suggest message",
    },
    sessionRoute: {
      chooseTitle: "Choose a session",
      multipleMatches: "More than one session matches {shortId}.",
      additionalMatches: "Search results remain. Use a longer id prefix.",
      bootDraftRecovery: "Copy any text below before opening another session.",
      homeUnavailableTitle: "Start a session",
      homeUnavailableBody:
        "OpenClaw couldn’t open Home. Choose New session or open another session from Sessions.",
      startConversation: "New session",
      catalogShareUnavailable: "This shared session route is unavailable.",
      catalogShareInvalid:
        "The session ID in this {catalog} link has the wrong length or characters. Ask whoever shared it for a fresh link.",
    },
  },
} satisfies TranslationMap;

export const registerSessionNavigationEnglish = Object.assign(
  () => mergeCatalog(en, enSessionNavigation),
  { catalog: enSessionNavigation },
);
