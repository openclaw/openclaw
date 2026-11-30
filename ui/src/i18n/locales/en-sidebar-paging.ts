import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Group paging outcomes load with the sidebar's lazy Show more control.
const enSidebarPaging = {
  sidebarPaging: {
    failed: "Couldn’t load older sessions.",
    end: "No more sessions",
  },
} satisfies TranslationMap;

export const registerSidebarPagingEnglish = Object.assign(
  () => {
    en.sidebarPaging = enSidebarPaging.sidebarPaging;
  },
  { catalog: enSidebarPaging },
);
