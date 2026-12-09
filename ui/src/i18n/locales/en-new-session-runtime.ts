import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Chat and placement recovery need these statuses without the New Session form catalog.
const enNewSessionRuntime = {
  newSession: {
    requiredWorkerUnavailable:
      "The required device is unavailable. Ask an admin to check the cloud profile, then retry.",
    requiredWorkerChanged:
      "The device requirement changed. Start a new session. Your saved message hasn’t been sent.",
    placementStartFailed: "Couldn’t start this session. Retry setup. {error}",
    placementStillStarting:
      "Device setup was still in progress at the last check. Your message hasn’t been sent. Retry checks setup first.",
    placementCompletionUnconfirmed:
      "OpenClaw couldn’t confirm whether device setup finished. Your message hasn’t been sent. Retry checks setup first.",
    placementCancelled:
      "Session setup was interrupted and the temporary session was cleaned up. Your prompt is kept here.",
    cloud: "Cloud",
    starting: "Starting",
    followUpCommandsUnavailable: "Commands are available after the session is created.",
    followUpReloadBlocked:
      "Finish starting the session or remove its follow-up messages and draft before reloading.",
    followUpsPaused:
      "The first message was not sent. Review it before retrying these follow-up messages.",
    followUpsAdmissionFailed:
      "Your follow-up messages are held. Retry them after checking browser storage.",
    createFailed: "OpenClaw couldn’t confirm the session was created.",
    retrySetup: "Retry setup",
    preferenceSaveUnconfirmed:
      "OpenClaw couldn’t confirm it saved your new session choices. Check your choices before starting a session.",
    worktreeNameClearUnconfirmed:
      "OpenClaw couldn’t confirm it cleared the saved worktree name. Check Name before creating another worktree.",
  },
} satisfies TranslationMap;

export const registerNewSessionRuntimeEnglish = Object.assign(
  () => {
    Object.assign(en.newSession, enNewSessionRuntime.newSession);
  },
  { catalog: enNewSessionRuntime },
);
