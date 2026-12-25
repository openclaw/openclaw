import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

export const modelAccountInventoryCopy = {
  inventoryFailed: "Couldn’t load saved accounts. Refresh to try again.",
} satisfies TranslationMap;

export function registerModelAccountListEnglish(): void {
  Object.assign(en.profilePage.modelAccounts, modelAccountInventoryCopy);
}
