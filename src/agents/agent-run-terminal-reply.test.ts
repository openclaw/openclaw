import { describe, expect, it } from "vitest";
import { resolveAutomationReplyState } from "../auto-reply/reply/automation-reply-payloads.js";
import {
  filterAgentRunTerminalPayloadsForPresentation,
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

  it.each([
    "HEARTBEAT_OK",
    " \tHEARTBEAT_OK\n\n",
    "HEARTBEAT_OK.",
    "**HEARTBEAT_OK**",
    "`HEARTBEAT_OK`",
    "<b>HEARTBEAT_OK</b>",
    "<final>HEARTBEAT_OK</final>",
    "<think>quiet</think>\nHEARTBEAT_OK",
    "<think>quiet</think>\n<final>HEARTBEAT_OK</final>",
  ])("keeps a heartbeat-only reply %j silent", (rawText) => {
    expect(prepareAgentRunTerminalReply({ rawText })).toEqual({
      text: "",
      terminalReply: { disposition: "silent" },
    });
  });

  it.each([
    "HEARTBEAT_OK Everything is ready.",
    "Everything is ready. HEARTBEAT_OK",
    "Mention HEARTBEAT_OK in an answer.",
  ])("keeps visible text beside a heartbeat token in %j", (rawText) => {
    expect(prepareAgentRunTerminalReply({ rawText })).toEqual({
      text: rawText,
      terminalReply: { disposition: "visible", text: rawText },
    });
  });

  it("keeps an empty reply empty instead of authored silence", () => {
    expect(prepareAgentRunTerminalReply({ rawText: "  \n" }).terminalReply).toEqual({
      disposition: "empty",
    });
  });

  it("completes a required heartbeat-only turn silently", () => {
    const prepared = prepareAgentRunTerminalReply({ rawText: "HEARTBEAT_OK" });
    const presented = filterAgentRunTerminalPayloadsForPresentation({
      payloads: [{ text: "HEARTBEAT_OK" }],
    });
    expect(presented).toEqual([]);

    const execution = {
      status: "ok",
      result: {
        payloads: presented,
        meta: { terminalReply: prepared.terminalReply },
      },
    } as never;
    const completion = resolveAutomationReplyState(execution).resolveCompletion(
      "required",
      "missing",
    );
    expect(completion.outcome).toBe("silent");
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
