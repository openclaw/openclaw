import { expect, it } from "vitest";
import { resolveSessionToolListingClientCaps } from "./openclaw-tools.client-caps.js";

const sessionKey = "agent:main:dashboard:chart";

it.each([
  ["adds widgets for a sender who can show them", ["tool-events"], ["inline-widgets"]],
  ["keeps the chat's list for other senders", ["tool-events"], ["ui-commands"]],
  ["keeps the chat's list when it has widgets", ["inline-widgets", "ui-commands"], undefined],
] as const)("%s", (name, stored, clientCaps) => {
  const listed = resolveSessionToolListingClientCaps({
    sessionKey,
    clientCaps: clientCaps && [...clientCaps],
    preparedSessionEntry: {
      sessionKey,
      entry: { sessionId: "chart", clientCapabilities: [...stored] },
    },
  });
  expect(listed).toEqual(name.startsWith("adds") ? [...stored, "inline-widgets"] : stored);
});
