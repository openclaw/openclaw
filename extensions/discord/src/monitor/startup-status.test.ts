// Discord tests cover startup status plugin behavior.
import { expect, it } from "vitest";
import { formatDiscordStartupStatusMessage } from "./startup-status.js";

const botIdentity = "bot-1 (Molty)";
it.each([
  [{ gatewayReady: true, botIdentity }, "logged in to discord as bot-1 (Molty)"],
  [
    { gatewayReady: false, botIdentity },
    "discord client initialized as bot-1 (Molty); awaiting gateway readiness",
  ],
  [{ gatewayReady: false }, "discord client initialized; awaiting gateway readiness"],
] as const)("formats Discord startup for %j", (params, expected) => {
  expect(formatDiscordStartupStatusMessage(params)).toBe(expected);
});
