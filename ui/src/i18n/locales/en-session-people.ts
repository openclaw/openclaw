import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionPeople = {
  sessionsView: {
    searchPeople: "Search people and agents…",
    noPeopleMatch: "No people or agents match your search.",
  },
} satisfies TranslationMap;

export const registerSessionPeopleEnglish = Object.assign(
  () => {
    Object.assign(en.sessionsView, enSessionPeople.sessionsView);
  },
  { catalog: enSessionPeople },
);
