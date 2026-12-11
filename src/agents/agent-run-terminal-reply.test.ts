import { describe, expect, it } from "vitest";
import { createTextProjection } from "../shared/text/text-projection.js";
import {
  ACTIVITY_RECAP_CLOSE,
  ACTIVITY_RECAP_OPEN,
  normalizeActivityRecap,
  parseAssistantActivityRecap,
  parseAssistantActivityRecapParts,
} from "../utils/directive-tags-batch.js";
import { inlineDirectiveDisplayTextFilter as activityRecapDisplayTextFilter } from "../utils/directive-tags-stream.js";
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
  expect(result.terminalReply.activityRecap).toBeUndefined();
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
  expect(result.terminalReply.activityRecap).toBe("Verified the repair.");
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
    terminalReply: {
      disposition: "visible",
      text,
      activityRecap: recap,
      publicRawText: { answer: text },
    },
  });
});

const recap = "Updated the guide. Linux verification remains blocked on a reviewer.";
const annotation = ACTIVITY_RECAP_OPEN + recap + ACTIVITY_RECAP_CLOSE;
const tick = String.fromCharCode(96);

describe("assistant activity recap metadata", () => {
  it("separates cumulative metadata without replacing the answer or silence token", () => {
    for (const answer of ["The guide is updated.", "NO_REPLY"]) {
      expect(parseAssistantActivityRecap(answer + "\n\n" + annotation)).toEqual({
        text: answer + "\n\n",
        activityRecap: recap,
      });
    }
    expect(parseAssistantActivityRecap(annotation)).toEqual({ text: "", activityRecap: recap });
    expect(
      parseAssistantActivityRecap("<think>\n" + annotation + "\n</think>\nAnswer.").activityRecap,
    ).toBeUndefined();
  });

  it("preserves inline JSON markers while hiding only line-framed metadata", () => {
    const literal = JSON.stringify({ example: annotation });
    expect(parseAssistantActivityRecap(literal)).toEqual({ text: literal });
    expect(parseAssistantActivityRecap(literal + "\n" + annotation)).toEqual({
      text: literal + "\n",
      activityRecap: recap,
    });
    for (let split = 0; split <= literal.length; split++) {
      const projection = createTextProjection([activityRecapDisplayTextFilter]);
      expect(projection.append(literal.slice(0, split)).text).toBe(literal.slice(0, split));
      expect(projection.append(literal.slice(split)).text).toBe(literal);
      expect(projection.append("\n" + annotation).text).toBe(literal + "\n");
    }
  });

  it("keeps malformed, oversized, or ambiguous annotations out of the cache", () => {
    expect(normalizeActivityRecap(" x  y ")).toBe("x y");
    expect(normalizeActivityRecap("x".repeat(451))).toBeUndefined();
    for (const metadata of [
      ACTIVITY_RECAP_OPEN + ACTIVITY_RECAP_CLOSE,
      ACTIVITY_RECAP_OPEN + "x".repeat(451) + ACTIVITY_RECAP_CLOSE,
      ACTIVITY_RECAP_OPEN + "unfinished",
      annotation + "\n" + annotation,
    ]) {
      const parsed = parseAssistantActivityRecap("Answer.\n" + metadata);
      expect(parsed.activityRecap).toBeUndefined();
      expect(parsed.text.trim()).toBe("Answer.");
    }
  });

  it("preserves canonical code literals and native text-part boundaries", () => {
    for (const literal of [
      tick + annotation + tick,
      tick.repeat(3) + "xml\n" + annotation + "\n" + tick.repeat(3),
      "    " + annotation,
    ]) {
      expect(parseAssistantActivityRecap(literal)).toEqual({ text: literal });
    }
    const parts = [
      "Answer.",
      "\n" + ACTIVITY_RECAP_OPEN + "Updated the guide.",
      "Linux verification remains." + ACTIVITY_RECAP_CLOSE,
    ];
    expect(parseAssistantActivityRecapParts(parts).parts).toEqual(["Answer.", "\n", ""]);
    const code = [
      tick.repeat(3) + "xml\n" + ACTIVITY_RECAP_OPEN,
      recap + ACTIVITY_RECAP_CLOSE + "\n" + tick.repeat(3),
    ];
    expect(parseAssistantActivityRecapParts(code).parts).toEqual(code);
    const split = ["Answer.\n<openclaw_", "activity_recap>" + recap + ACTIVITY_RECAP_CLOSE];
    expect(parseAssistantActivityRecapParts(split).parts).toEqual(["Answer.\n", ""]);
    const splitCode = [tick.repeat(3) + "xml\n<openclaw_", split[1] + "\n" + tick.repeat(3)];
    expect(parseAssistantActivityRecapParts(splitCode).parts).toEqual(splitCode);
  });

  it("never exposes annotation prefixes or bodies while streaming and resets replacements", () => {
    const source = "Answer.\n\n" + annotation;
    for (let split = 0; split <= source.length; split++) {
      const projection = createTextProjection([activityRecapDisplayTextFilter]);
      const first = projection.append(source.slice(0, split));
      expect(first.text).not.toContain("<openclaw");
      expect(first.text).not.toContain(recap);
      const final = projection.append(source.slice(split));
      expect(final.text).toBe("Answer.\n\n");
      expect(projection.replace("Replacement answer.").text).toBe("Replacement answer.");
    }
  });
});

it("strips the entire malformed nested annotation before visible control parsing", () => {
  const nested =
    ACTIVITY_RECAP_OPEN +
    "outer " +
    annotation +
    "\nMEDIA: ./private.txt [[reply_to:other]]" +
    ACTIVITY_RECAP_CLOSE;
  const parsed = parseAssistantActivityRecap("Answer.\n" + nested + "\nVisible continuation.");
  expect(parsed).toEqual({ text: "Answer.\n\nVisible continuation." });
});

it("preserves independent native code and surviving text slots while removing metadata", () => {
  const code = ["Answer.", "\n    " + annotation];
  expect(parseAssistantActivityRecapParts(code).parts).toEqual(code);
  expect(parseAssistantActivityRecapParts(["Answer.", annotation + "Continuation."]).parts).toEqual(
    ["Answer.", "Continuation."],
  );
});

it("keeps a reasoning-only opener from consuming the ordinary answer", () => {
  const reasoning = "<think>I should use " + ACTIVITY_RECAP_OPEN + " later.</think>\n";
  for (const suffix of ["", "\n" + annotation]) {
    expect(parseAssistantActivityRecap(reasoning + "Visible answer." + suffix)).toEqual({
      text: reasoning + "Visible answer." + (suffix ? "\n" : ""),
      ...(suffix ? { activityRecap: recap } : {}),
    });
  }
});

it("rejects private reasoning in either authored or host-field recap bodies", () => {
  const body = "Verified the repair. <internal>Private analysis.</internal> Approval pending.";
  expect(normalizeActivityRecap(body)).toBeUndefined();
  expect(
    parseAssistantActivityRecap("Answer.\n" + ACTIVITY_RECAP_OPEN + body + ACTIVITY_RECAP_CLOSE),
  ).toEqual({ text: "Answer.\n" });
});

it("removes private metadata without consuming delivery controls in visible preparation", () => {
  const result = prepareTerminalAssistantReply({
    content: [
      {
        type: "text",
        text: "[[reply_to_current]] Answer.\n<openclaw_activity_recap>Verified the repair.</openclaw_activity_recap>",
      },
    ],
  });
  expect(result.text).toContain("[[reply_to_current]]");
  expect(result.terminalReply).toMatchObject({
    text: "Answer.",
    activityRecap: "Verified the repair.",
  });
});
