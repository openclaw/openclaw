import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enNewSessionRuntime = {
  newSession: {
    requiredWorkerUnavailable:
      "The required device is unavailable. Ask an admin to check the cloud profile, then retry.",
    requiredWorkerChanged:
      "The device requirement changed. Start a new session. Your saved message hasn’t been sent.",
    placementStartFailed: "Check session setup. {error}",
    placementStillStarting:
      "Device setup was still in progress at the last check. Your message hasn’t been sent. Retry checks setup first.",
    placementCompletionUnconfirmed:
      "OpenClaw couldn’t confirm whether device setup finished. Your message hasn’t been sent. Retry checks setup first.",
    placementStartOld:
      "This start was interrupted more than an hour ago. Check that your message isn’t already in this chat, then retry.",
    placementCancelled:
      "Session setup was interrupted and the temporary session was cleaned up. Your prompt is kept here.",
    cloud: "Cloud",
    followUpCommandsUnavailable: "Commands are available after the session is created.",
    followUpReloadBlocked:
      "Finish starting the session or remove its follow-up messages and draft before reloading.",
    retrySetup: "Retry setup",
  },
} satisfies TranslationMap;

export const registerNewSessionRuntimeEnglish = Object.assign(
  () => {
    Object.assign(en.newSession, enNewSessionRuntime.newSession);
  },
  { catalog: enNewSessionRuntime },
);
