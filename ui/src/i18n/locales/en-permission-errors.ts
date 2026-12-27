import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enPermissionErrors = {
  runtimeErrors: {
    permissionDenied:
      "This connection doesn’t have read access to {feature}. Ask the person who manages your access to grant it.",
    permissionFeatures: {
      "channel status": "channel status",
      "cron status": "the scheduler’s status",
      "session history": "chat history",
      logs: "logs",
      "model providers": "model providers",
      "scheduled tasks": "automations",
      "the context breakdown": "the context breakdown",
      usage: "usage",
      "usage details": "usage details",
      "agent list": "the agent list",
      "effective tools": "effective tools",
      "web search": "web search settings",
      "gateway diagnostics": "Gateway diagnostics",
    },
  },
} satisfies TranslationMap;

export const registerPermissionErrorsEnglish = Object.assign(
  () => {
    Object.assign(en.runtimeErrors, enPermissionErrors.runtimeErrors);
  },
  { catalog: enPermissionErrors },
);
