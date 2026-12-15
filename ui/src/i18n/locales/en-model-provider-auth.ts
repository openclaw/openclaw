import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  channels: { hub: { setUp: "Set up" } },
  modelProviders: {
    status: { apiKey: "API key" },
    profiles: {
      kindApiKey: "API key",
      kindToken: "Access token",
      kindOauth: "Signed-in account",
      kindNumbered: "{kind} {number}",
    },
  },
  attention: {
    signInEnds:
      "Your {provider} sign-in for {account} ends {time}. Sign in again to keep using it.",
  },
} satisfies TranslationMap;

export const registerModelProviderAuthEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
