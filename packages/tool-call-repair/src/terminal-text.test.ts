import { expect, it } from "vitest";
import { assessToolCallShapedTerminalText } from "./terminal-text.js";

// Fixtures are composed so the markup never appears as a complete executable-shaped tag.
const LT = "<";
const GT = ">";
const fence = "```";

const call = '{"name":"read","arguments":{"path":"README.md"}}';
const replayCall = '[tool call id=a1 name=read] {"path":"README.md"}';
const replayResult = '[tool result id=a1 name=read] {"ok":true}';
const xmlCall = `${LT}function=read${GT}${LT}parameter=path${GT}README.md${LT}/parameter${GT}${LT}/function${GT}`;
const toolcallWrap = `${LT}tool_call${GT}${xmlCall}${LT}/tool_call${GT}`;

it.each([
  ["a single replay call", replayCall],
  ["a call/result replay pair", `${replayCall}\n${replayResult}`],
  ["replay blocks around blank lines", `\n\n ${replayCall}\n\n${replayResult}\n `],
  ["two replay calls", `${replayCall}\n[tool call id=a2 name=read] {"path":"MORE.md"}`],
])("marks %s as suppressible protocol text", (_name, text) => {
  expect(assessToolCallShapedTerminalText(text)).toEqual({
    detection: { kind: "bracketed_tool_call", toolName: "read" },
    suppressible: true,
  });
});

it.each([
  ["whole-reply JSON call", call],
  ["tool-call-wrapped function markup", toolcallWrap],
  ["legacy bracketed call", '[TOOL_CALL] {"tool":"read","args":{"path":"README.md"}}'],
  ["react action", 'Action: read\nAction Input: {"path":"README.md"}'],
  ["end-tool-request shape", "[read]\npath: README.md\n[END_TOOL_REQUEST]"],
  ["a fenced code example", `Example:\n${fence}json\n${call}\n${fence}\n`],
  ["a fenced replay transcript excerpt", `Quote:\n${fence}\n${replayCall}\n${fence}\n`],
  ["prose mentioning a call", `I will run ${call} later.`],
  ["prose around a replay block", `Status:\n${replayCall}\nDone.`],
  ["a truncated replay body", '[tool call id=a1 name=read] {"path":'],
])("keeps %s as visible log-only text", (_name, text) => {
  const assessment = assessToolCallShapedTerminalText(text);
  expect(assessment).toBeDefined();
  expect(assessment?.suppressible).toBe(false);
});

it.each([
  ["prose", "Everything is fine."],
  ["an empty string", ""],
  ["a stripped tool-bracket block the detector does not name", '[tool:read] {"path":"README.md"}'],
  ["bare function markup without a tool_call wrapper", xmlCall],
  ["a replay header without JSON body", "[tool call id=a1 name=read] later"],
])("returns no assessment for %s", (_name, text) => {
  expect(assessToolCallShapedTerminalText(text)).toBeUndefined();
});

it("passes the detection through for the caller's diagnostic", () => {
  expect(assessToolCallShapedTerminalText(call)?.detection).toEqual({
    kind: "json_tool_call",
    toolName: "read",
  });
});

it("exempts tool names the caller decodes itself", () => {
  const messageCall = '[tool call id=m1 name=message] {"action":"send","message":"hi"}';
  expect(
    assessToolCallShapedTerminalText(messageCall, { exemptToolNames: new Set(["message"]) }),
  ).toEqual({
    detection: { kind: "bracketed_tool_call", toolName: "message" },
    suppressible: false,
  });
  // The option is documented as lowercased names; non-lowercase entries do not exempt.
  expect(
    assessToolCallShapedTerminalText(messageCall, { exemptToolNames: new Set(["MESSAGE"]) }),
  ).toMatchObject({ suppressible: true });
  expect(
    assessToolCallShapedTerminalText(messageCall, { exemptToolNames: new Set(["read"]) }),
  ).toMatchObject({ suppressible: true });
});

it("stays log-only for oversized replies", () => {
  const huge = `[tool call id=a1 name=read] {"path":"${"x".repeat(200_001)}"}`;
  expect(assessToolCallShapedTerminalText(huge)).toMatchObject({
    detection: { kind: "bracketed_tool_call", toolName: "read" },
    suppressible: false,
  });
});
