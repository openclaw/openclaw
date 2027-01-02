import { describe, expect, it } from "vitest";
import {
  HEARTBEAT_RESPONSE_TOOL_PROMPT,
  isHeartbeatAcknowledgementText,
  resolveHeartbeatPromptForResponseTool,
  stripHeartbeatToken,
} from "./heartbeat.js";
import { HEARTBEAT_TOKEN, SILENT_REPLY_TOKEN } from "./tokens.js";

function expectStripped(
  input: string | undefined,
  mode: "message" | "heartbeat",
  shouldSkip: boolean,
  text: string,
  didStrip: boolean,
) {
  expect(stripHeartbeatToken(input, { mode })).toEqual({ shouldSkip, text, didStrip });
}

describe("stripHeartbeatToken", () => {
  it("skips empty or token-only replies", () => {
    expectStripped(undefined, "heartbeat", true, "", false);
    expectStripped("  ", "heartbeat", true, "", false);
    expectStripped(HEARTBEAT_TOKEN, "heartbeat", true, "", true);
    expectStripped(`${HEARTBEAT_TOKEN}.`, "message", true, "", true);
    expectStripped(`${HEARTBEAT_TOKEN}?`, "message", true, "", true);
    expectStripped(`**${HEARTBEAT_TOKEN}**`, "message", true, "", true);
    expectStripped(`<b>${HEARTBEAT_TOKEN}</b>`, "message", true, "", true);
  });

  it.each([
    [`hello ${HEARTBEAT_TOKEN} there`, `hello ${HEARTBEAT_TOKEN} there`, false],
    [`<code>${HEARTBEAT_TOKEN}</code>\nfirst\n  second`, "first\n  second", true],
    [`first\n  second ${HEARTBEAT_TOKEN}.`, "first\n  second.", true],
    [`${HEARTBEAT_TOKEN}\n<https://example.org/report>`, "<https://example.org/report>", true],
    [`<https://example.org/report>\n${HEARTBEAT_TOKEN}`, "<https://example.org/report>", true],
    [`${HEARTBEAT_TOKEN} <b>Alert: disk full.</b>`, "<b>Alert: disk full.</b>", true],
    [`${HEARTBEAT_TOKEN}\n{}`, "{}", true],
    [`{}\n${HEARTBEAT_TOKEN}`, "{}", true],
    [`${HEARTBEAT_TOKEN}\n[]`, "[]", true],
    [`${HEARTBEAT_TOKEN}\n?`, "?", true],
    [`?\n${HEARTBEAT_TOKEN}`, "?", true],
    [`**${HEARTBEAT_TOKEN}**\n?`, "?", true],
  ] as const)("preserves content around the token in %s", (input, text, didStrip) => {
    expectStripped(input, "message", false, text, didStrip);
  });
});

describe("isHeartbeatAcknowledgementText", () => {
  it.each([undefined, "HEARTBEAT_OK", "HEARTBEAT_OK all good"])(
    "recognizes %s as a quiet acknowledgement",
    (text) => {
      expect(isHeartbeatAcknowledgementText(text)).toBe(true);
    },
  );

  it("preserves substantive replies and the legacy acknowledgement length limit", () => {
    expect(isHeartbeatAcknowledgementText("NO_REPLY")).toBe(false);
    expect(isHeartbeatAcknowledgementText("NO_REPLY: actual reminder")).toBe(false);
    expect(isHeartbeatAcknowledgementText("HEARTBEAT_OK all good", 0)).toBe(false);
  });

  it.each(["NO_R", "no_r", "NO_RE", " No_R ", "no_repl"])(
    "treats a truncated silent token %s as a quiet acknowledgement (#170158)",
    (text) => {
      expect(isHeartbeatAcknowledgementText(text)).toBe(false);
      expect(isHeartbeatAcknowledgementText(text, undefined, true)).toBe(true);
      expectStripped(text, "message", false, text.trim(), false);
    },
  );

  it.each(["no_", "no_r.", "NO_RESP", "No", "No.", "NO", "NO_REPLY: actual reminder"])(
    "keeps ordinary short replies like %s substantive on heartbeats",
    (text) => {
      expect(isHeartbeatAcknowledgementText(text, undefined, true)).toBe(false);
    },
  );
});

describe("resolveHeartbeatPromptForResponseTool", () => {
  const custom = "Check the deployment queue and only interrupt the user for blockers.";
  it.each([undefined, custom])("preserves custom prompts and the tool contract: %s", (input) => {
    const prompt = resolveHeartbeatPromptForResponseTool(input);
    if (input) {
      expect(prompt).toContain("Check the deployment queue");
    } else {
      expect(prompt).toBe(HEARTBEAT_RESPONSE_TOOL_PROMPT);
      expect(prompt).not.toContain(HEARTBEAT_TOKEN);
    }
    for (const text of [
      "heartbeat_respond",
      "notify=false",
      `${SILENT_REPLY_TOKEN} when nothing needs the user's attention`,
      "only the alert text",
    ]) {
      expect(prompt).toContain(text);
    }
  });
});
