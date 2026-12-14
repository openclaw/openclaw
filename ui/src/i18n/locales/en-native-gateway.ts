import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enNativeGateway = {
  runtimeErrors: {
    nativeCredential:
      "The app sent Gateway sign-in details OpenClaw couldn’t use. Reconnect in the app.",
    nativeAuthorization:
      "OpenClaw couldn’t use the app’s response to authorize this window. Reconnect in the app.",
    nativeGateway:
      "This window was opened for a different Gateway address. Select the Gateway in the app.",
    nativeUnavailable:
      "This window can’t get Gateway authorization from the app. Reopen it in the app.",
    nativeChallenge: "OpenClaw couldn’t use the Gateway’s request to verify this connection.",
    nativeTimeout:
      "The app didn’t authorize this window in time. If it keeps happening, reconnect in the app.",
    nativeClosed: "Native dashboard document closed",
  },
} satisfies TranslationMap;

export const registerNativeGatewayEnglish = Object.assign(
  () => Object.assign(en.runtimeErrors, enNativeGateway.runtimeErrors),
  { catalog: enNativeGateway },
);
