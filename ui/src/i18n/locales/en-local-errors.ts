import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enLocalErrors = {
  notificationErrors: {
    testFailed: "Couldn’t send the test notification. Try again.",
    changeFailed: "Couldn’t start the notification change. Try again.",
    changeUnconfirmed:
      "Couldn’t confirm the notification change. Check your settings before trying again.",
    gatewayChanged: "Gateway changed before the notification change could be saved.",
    manageDenied:
      "You need Gateway write access to manage browser notifications. Ask an admin for access.",
    readDenied: "Your Gateway access does not allow reading notification preferences.",
    vapidKey:
      "The Gateway didn’t send the key needed for browser notifications. Check the Gateway connection before trying again.",
    serviceWorkerTimeout: "Notification setup timed out. Try enabling notifications again.",
    unavailable:
      "Push notifications aren’t available in this browser. Try opening the Control UI in a browser that supports them.",
    enableFirst: "Enable notifications before changing notification preferences.",
    vapidMismatch:
      "This browser’s notification subscription doesn’t match this Gateway. Use this Gateway’s own Control UI address, or ask whoever runs the mutually trusted Gateways to use matching notification keys.",
    permission:
      "Notification permission not granted ({permission}). Try again and allow notifications if prompted.",
    permissionDenied:
      "Notifications are blocked. Allow notifications in this site’s browser permissions.",
  },
  nativeDeviceEditError: "OpenClaw couldn’t confirm that the app saved this setting.",
} satisfies TranslationMap;

export const registerLocalErrorsEnglish = Object.assign(
  () => {
    en.notificationErrors = enLocalErrors.notificationErrors;
    en.nativeDeviceEditError = enLocalErrors.nativeDeviceEditError;
  },
  { catalog: enLocalErrors },
);
