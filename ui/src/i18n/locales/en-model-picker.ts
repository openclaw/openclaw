import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    modelControls: {
      noMatchingModels: "No models match your search",
      runsOn: "Runs on",
      cooldown: "Cooldown {time}",
      cooldownStatus: "Cooling down",
      configureModels: "Configure models",
      contextActiveAndMax: "{active} active · {maximum} max",
      audioInput: "Audio input",
      chatOnlyHelp: "No file, command, or browser access. Choose another model to use tools.",
      modelsRefreshFailed: "Couldn’t refresh the model list. Reopen the model picker to try again.",
      claudeCliNotReady: "These Claude CLI models aren’t available to select.",
      emptyModelsAction: "Manage models",
      providerModels: "{provider} models",
      allModels: "All models ({count})",
    },
  },
} satisfies TranslationMap;

export const registerModelPickerEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
