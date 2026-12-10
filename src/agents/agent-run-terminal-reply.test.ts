import { describe, expect, it } from "vitest";
import {
  filterAgentRunTerminalPayloadsForPresentation,
  prepareAgentRunTerminalReply,
} from "./agent-run-terminal-reply.js";
import { prepareTerminalAssistantReply } from "./assistant-terminal-reply.js";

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

it("preserves native recap code literals without caching them as metadata", () => {
  const annotation = "<openclaw_activity_recap>Literal example.</openclaw_activity_recap>";
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "Answer." },
      { type: "text", text: "\n    " + annotation },
    ],
  };
  const original = JSON.stringify(message);
  const result = prepareTerminalAssistantReply(message);
  expect(result.activityRecap).toBeUndefined();
  expect(result.text).toContain(annotation);
  expect(JSON.stringify(message)).toBe(original);
});

it("extracts a standalone native recap part without replacing the answer", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "Answer." },
      {
        type: "text",
        text: "<openclaw_activity_recap>Verified the repair.</openclaw_activity_recap>",
      },
    ],
  };
  const original = JSON.stringify(message);
  const result = prepareTerminalAssistantReply(message);
  expect(result.activityRecap).toBe("Verified the repair.");
  expect(result.text).toBe("Answer.");
  expect(JSON.stringify(message)).toBe(original);
});

it("keeps exact JSON marker literals in the native final while extracting its recap", () => {
  const text = '{"example":"<openclaw_activity_recap>sample</openclaw_activity_recap>"}';
  const recap = "Explained the literal marker. No work remains.";
  const prepared = prepareTerminalAssistantReply({
    content: [
      { type: "text", text },
      { type: "text", text: `<openclaw_activity_recap>${recap}</openclaw_activity_recap>` },
    ],
  });
  expect(prepared).toEqual({
    text,
    activityRecap: recap,
    terminalReply: { disposition: "visible", text },
  });
});
