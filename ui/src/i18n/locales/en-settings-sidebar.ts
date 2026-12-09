import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Sidebar navigation and save feedback must work without the Config/search catalog.
const enSettingsSidebar = {
  agents: { createdBy: "Created by {id}" },
  configView: {
    applying: "Applying…",
    autoSaveSaving: "Saving…",
    autoSaveSaved: "Saved",
    autoSaveDeferred: "Saved; waiting to apply",
    autoSavePaused: "Autosave paused after reconnect",
    saveNow: "Save",
    autoSaveFailed: "Settings save needs attention",
    autoSaveRejected: "Couldn’t apply settings. Review your changes.",
    discardChanges: "Discard changes",
    discardChangesTitle: "Discard unsaved changes?",
    discardChangesMessage: "Edits that didn't save are lost, and settings reload from the Gateway.",
    autoSaveConflict: "Settings changed elsewhere",
    retry: "Retry",
    applyChanges: "Apply changes",
    writeGatewayChanged:
      "This draft belongs to a different Gateway. Reconnect to that Gateway to check whether the change was saved, or discard the draft.",
    writeUnconfirmed: "OpenClaw couldn’t confirm the last settings change. Your draft is kept.",
    reloadBlocked: "Finish saving or discard pending config changes before reloading.",
    rawDraftBlocksApply: "Save or discard edits in the Raw editor before applying changes.",
    rawDraftBlocksFormEdit:
      "Unsaved raw config edits could not be parsed; resolve them in the Raw editor before changing settings.",
    rawDraftUnverified:
      "Cannot verify the raw draft against the saved configuration; reload and retry.",
  },
} satisfies TranslationMap;

export const registerSettingsSidebarEnglish = Object.assign(
  () => {
    Object.assign(en.agents, enSettingsSidebar.agents);
    Object.assign(en.configView, enSettingsSidebar.configView);
  },
  { catalog: enSettingsSidebar },
);
