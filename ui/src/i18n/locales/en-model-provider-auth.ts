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
    modelAuthExpired: "Account needs attention: {providers}",
    authExpired: "Account needs attention",
    signInRequired: "Sign-in required",
    apiKeyRequired: "API key needs attention",
    signIn: "Sign in",
    updateApiKey: "Update API key",
    modelAuthExpiredState: "{status} · {time}",
    modelAuthExpiredWithScope: "{scope} · {status} · {time}",
    reconnect: "Review account",
    alerts: {
      modelAuthExpiredQuestion:
        "These model-provider credentials need attention:\n{facts}\nExplain what expired and how to re-authenticate them.",
    },
    signInEnds:
      "Your {provider} sign-in for {account} ends {time}. Sign in again to keep using it.",
  },
} satisfies TranslationMap;

export const registerModelProviderAuthEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
