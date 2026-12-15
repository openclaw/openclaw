import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    modelFavorites: {
      label: "Favorites",
      saving: "Saving favorites…",
      add: "Add {model} to favorites",
      remove: "Remove {model} from favorites",
      unavailable: "Couldn’t load favorites.",
      notRefreshed: "Couldn’t refresh favorites.",
      savedNotRefreshed: "Saved. Couldn’t refresh favorites.",
      saveFailed: "Couldn’t save favorites.",
    },
  },
} satisfies TranslationMap;

export const registerModelFavoritesEnglish = Object.assign(
  () => {
    Object.assign(en.chat, catalog.chat);
  },
  { catalog },
);
