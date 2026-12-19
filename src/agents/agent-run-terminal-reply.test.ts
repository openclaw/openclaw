import { describe, expect, it } from "vitest";
import {
  endsWithSilentReplyLine,
  filterAgentRunTerminalPayloadsForPresentation,
  prepareAgentRunReplyText,
  prepareAgentRunTerminalReply,
} from "./agent-run-terminal-reply.js";

describe("prepareAgentRunTerminalReply", () => {
  it.each([
    {
      name: "an acknowledgement-only message",
      payload: { text: "HEARTBEAT_OK" },
      visible: false,
    },
    {
      name: "visible text beside the acknowledgement",
      payload: { text: "HEARTBEAT_OK Everything is ready." },
      visible: true,
    },
    {
      name: "media beside the acknowledgement",
      payload: { text: "HEARTBEAT_OK", mediaUrl: "https://example.invalid/chart.png" },
      visible: true,
    },
    {
      name: "multiple media beside the acknowledgement",
      payload: {
        text: "HEARTBEAT_OK",
        mediaUrl: "  ",
        mediaUrls: ["  ", "https://example.invalid/chart.png"],
      },
      visible: true,
    },
  ])("projects $name through message presentation", ({ payload, visible }) => {
    expect(
      filterAgentRunTerminalPayloadsForPresentation({
        payloads: [payload],
      }),
    ).toEqual(visible ? [payload] : []);
  });

  it.each([
    ["answer\n\nNO_REPLY", "answer"],
    ["answer\r\n \tNO_REPLY \t\r\n\r\n", "answer"],
    ["answer\rNO_REPLY", "answer"],
    ["NO_REPLY\nanswer", "answer"],
    ["NO_REPLY\nNO_REPLY", "NO_REPLY"],
    ["<think>Done.</think><final>NO_REPLY\nNO_REPLY</final>", "NO_REPLY"],
    ["`<final>NO_REPLY</final>`", "`<final>NO_REPLY</final>`"],
    ["no_reply\nanswer", "answer"],
    ["answer\nNo_Reply", "answer"],
    ["no_reply\nNo_Reply", "No_Reply"],
    ["Mention NO_REPLY in an answer.", "Mention NO_REPLY in an answer."],
    ["answer\nNO_REPLY\nMore", "answer\nNO_REPLY\nMore"],
    ["answer NO_REPLY", "answer NO_REPLY"],
    ["answer\nNO_REPLY.", "answer\nNO_REPLY."],
    ["Mention no_reply in an answer.", "Mention no_reply in an answer."],
    ["answer\nNo_Reply.", "answer\nNo_Reply."],
  ])("prepares %j without reclassifying visible text", (rawText, text) => {
    expect(prepareAgentRunTerminalReply({ rawText })).toEqual({
      text,
      terminalReply: { disposition: "visible", text },
    });
  });

  it.each(["NO_REPLY", "no_reply", "No_Reply"])("keeps a whole-reply %s silent", (token) => {
    expect(prepareAgentRunTerminalReply({ rawText: ` \t${token}\n\n` })).toEqual({
      text: "",
      terminalReply: { disposition: "silent" },
    });
  });

  it.each([
    "**NO_REPLY**",
    "**no_reply**",
    "> NO_REPLY",
    '"NO_REPLY"',
    "**NO_REPLY**.",
    "<b>NO_REPLY</b>",
    "\n\n NO_REPLY \n\n",
  ])("keeps a wrapped whole-reply %j silent", (rawText) => {
    expect(prepareAgentRunTerminalReply({ rawText })).toEqual({
      text: "",
      terminalReply: { disposition: "silent" },
    });
  });

  it("keeps prose that mentions the token visible", () => {
    const rawText = "**NO_REPLY** is the silent token.";
    expect(prepareAgentRunReplyText(rawText)).toBe(rawText);
    expect(prepareAgentRunTerminalReply({ rawText }).terminalReply).toEqual({
      disposition: "visible",
      text: rawText,
    });
  });

  it("keeps a wrapped token after visible prose visible", () => {
    expect(prepareAgentRunReplyText("answer\n**NO_REPLY**")).toBe("answer\n**NO_REPLY**");
  });

  it.each([
    ["Nothing to report, so NO_REPLY.\n</think>\n\nNO_REPLY", undefined],
    ["<think>quiet</think>\nno_reply", undefined],
    ["<think>quiet</think>\n<final>no_reply</final>", undefined],
    ["<think>quiet</think>\nanswer\nNO_REPLY", "<think>quiet</think>\nanswer"],
    [
      "Alert: disk full.\n<think>check</think>\nNO_REPLY",
      "Alert: disk full.\n<think>check</think>",
    ],
  ])("classifies the answer after closed reasoning in %j", (rawText, text) => {
    expect(prepareAgentRunTerminalReply({ rawText }).terminalReply).toEqual(
      text === undefined ? { disposition: "silent" } : { disposition: "visible", text },
    );
  });

  it("preserves UTF-16 text exactly when retaining terminal evidence", () => {
    const text = `Unicode 🦞 and a lone surrogate \ud800`;
    expect(prepareAgentRunTerminalReply({ rawText: text })).toEqual({
      text,
      terminalReply: { disposition: "visible", text },
    });
  });

  it("keeps full prepared text separate from bounded, sanitized terminal evidence", () => {
    const text = `[Mon 2026-01-01 12:00 UTC] ${"A".repeat(5_000)}`;
    expect(prepareAgentRunTerminalReply({ rawText: `NO_REPLY\n${text}` })).toEqual({
      text,
      terminalReply: { disposition: "visible", text: `${"A".repeat(4_095)}…` },
    });
  });
});

describe("endsWithSilentReplyLine", () => {
  it.each(["NO_REPLY", "**NO_REPLY**", "> NO_REPLY", "answer\nNO_REPLY"])(
    "flags %j as ending on a silent reply",
    (rawText) => {
      expect(endsWithSilentReplyLine(rawText)).toBe(true);
    },
  );

  it.each(["NO_REPLY in text", "**NO_REPLY** extra", "answer\n**NO_REPLY**", "", undefined])(
    "does not flag %j",
    (rawText) => {
      expect(endsWithSilentReplyLine(rawText)).toBe(false);
    },
  );
});
