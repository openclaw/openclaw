import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    nativeRuntimeRecovery: {
      title: "Use {runtime}’s native permissions?",
      confirm: "Continue for this session",
      confirmMessage:
        "{runtime} will run on the Gateway device under its own permissions. OpenClaw’s optional native tool and sandbox restrictions, including workspace-only restrictions, won’t be enforced for this harness. Only this session is changed; other sessions and global configuration stay unchanged. OpenClaw-managed tools keep their own policy checks.",
      retryMessage: "Continue will retry the message you just sent.",
      chooseAnother: "Choose another model to keep this session’s current execution restrictions.",
      refreshFailed:
        "OpenClaw saved the session update but couldn’t refresh this session. Reload to see the saved model and permissions.\n{error}",
      reasons: {
        "sandbox-required": "{runtime} can’t run because this session requires a sandbox.",
        sandbox: "{runtime} runs on the computer running OpenClaw, outside this session’s sandbox.",
        "workspace-only": "{runtime} can’t limit its own file access to this session’s workspace.",
        "permission-mode": "{runtime} can’t enforce this session’s current permissions.",
        "tool-policy":
          "{runtime} can’t enforce this session’s restrictions on the tools it runs itself.",
        "remote-execution":
          "This session is configured to run commands on a remote device. {runtime} runs only on the computer running the Gateway.",
      },
    },
  },
} satisfies TranslationMap;

export const registerNativeRuntimeRecoveryEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
