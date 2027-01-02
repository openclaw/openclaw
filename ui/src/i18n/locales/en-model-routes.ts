import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enModelRoutes = {
  chat: {
    modelControls: {
      routes: {
        claudeCli: {
          label: "Claude CLI · native",
          detail:
            "Uses Claude CLI with its native login or selected account. API-key accounts have separate API charges.",
        },
        anthropicApi: {
          label: "API · OpenClaw",
          detail:
            "Uses the Anthropic API through OpenClaw. API charges are separate from Claude subscriptions.",
        },
        anthropicConfigured: {
          label: "Configured route",
          detail:
            "Uses the API or Claude CLI, depending on the runtime and account. Billing follows that account.",
        },
      },
      completionRoutes: {
        api: {
          label: "API · OpenClaw",
          detail:
            "Uses the provider’s API connection with OpenClaw’s runtime. API usage is billed to that provider account.",
        },
        cli: {
          label: "{runtime} · native",
          detail: "Uses {runtime} and its signed-in account. API-key accounts incur API charges.",
        },
        harness: {
          label: "{runtime}",
          detail: "Runs through the {runtime} agent runtime and the account it uses.",
        },
      },
    },
  },
} satisfies TranslationMap;

export const registerModelRoutesEnglish = Object.assign(() => mergeCatalog(en, enModelRoutes), {
  catalog: enModelRoutes,
});
