import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    sessionHeader: {
      moveToProject: {
        action: "Continue in project…",
        title: "Continue in a project",
        project: "Project",
        whatHappens: "What happens",
        sameChat: "Same chat, same history.",
        ownCopy: "It works in its own copy of {project}, on a new branch.",
        bringsOneFile: "It brings a copy of your edits to 1 file in {folder}.",
        bringsFiles: "It brings a copy of your edits to {count} files in {folder}.",
        startsFromFolder: "It starts from the work saved in {folder}.",
        startsFromLatest: "It starts from the latest {project} code.",
        filesStay: "Files from before stay where they are.",
        staysInProject: "It stays in {project} from now on.",
        move: "Continue in {project}",
        moving: "Setting up {project}",
        noProjects: "No projects are available yet. An admin can register one from Browse folders.",
        moved: "Continuing in {project}",
        failed: "Couldn’t continue this chat in a project. Try again.",
        continued: "Continued in {project}",
        copiedOneFile:
          "A copy of your edits to 1 file came along. Files from before stay where they were.",
        copiedFiles:
          "A copy of your edits to {count} files came along. Files from before stay where they were.",
        filesStayed: "Files from before stay where they were.",
      },
    },
  },
} satisfies TranslationMap;

export const registerChatMoveToProjectEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
