import { describe, expect, it } from "vitest";
import { findMarkdownCodeRegions as resolveCodeRanges } from "../../markdown-core/src/reasoning-tags.js";
import { detectToolCallShapedText } from "./attempt.js";

describe("detectToolCallShapedText", () => {
  it.each(["", '{"name":"earlier","arguments":{}}\n'])(
    "prefers fenced tool_calls JSON after %j",
    (prefix) => {
      expect(
        detectToolCallShapedText(
          prefix +
            '```json\n{"tool_calls":[{"function":{"name":"web_search","arguments":{"query":"x"}}}]}\n```',
        ),
      ).toEqual({ kind: "json_tool_call", toolName: "web_search" });
    },
  );

  it.each([
    { text: '{"tool_calls":[]}', expected: { kind: "json_tool_call" } },
    { text: '{"tool_calls":[false,{},[]]}', expected: { kind: "json_tool_call" } },
    {
      text: '{"toolCalls":[{"name":" read ","arguments":{}}]}',
      expected: { kind: "json_tool_call", toolName: "read" },
    },
    {
      text: '{"tool_calls":[[],[{"name":"first","args":{}}],{"name":"second","input":{}}]}',
      expected: { kind: "json_tool_call", toolName: "first" },
    },
    {
      text: '{"tool_calls":[{"tool_calls":[]},{"name":"later","arguments":{}}]}',
      expected: { kind: "json_tool_call" },
    },
    {
      text: '{"tool_calls":[],"toolCalls":[{"name":"later","arguments":{}}]}',
      expected: { kind: "json_tool_call" },
    },
    { text: '{"tool_calls":"read"}', expected: null },
    { text: '["tool_calls",{},[]]', expected: null },
  ])("preserves array-wrapper classification for $text", ({ text, expected }) => {
    expect(detectToolCallShapedText(text)).toEqual(expected);
  });

  it("detects XML and ReAct-style tool text", () => {
    expect(
      detectToolCallShapedText(
        "<tool_call><function=read><parameter=path>README.md</parameter></function></tool_call>",
      ),
    ).toEqual({ kind: "xml_tool_call", toolName: "read" });
    expect(detectToolCallShapedText('Action: exec\nAction Input: {"command":"pwd"}')).toEqual({
      kind: "react_action",
      toolName: "exec",
    });
  });

  const consumedOpenerCall = [
    "<function=exec>",
    "<parameter=command>",
    "cat >> notes.md <<'EOF'",
    "Seen: <function=NO_REPLY> then a stray </parameter> and a </function> in the log",
    "EOF",
    "</parameter>",
    "</function>",
  ].join("\n");
  const isExec = (name: string) => name === "exec";

  it.each([
    `Let me save that note.\n\n${consumedOpenerCall}\n</tool_call>`,
    `${consumedOpenerCall}\n</tool_call>`,
    "<function=exec>\n<parameter=command>\necho </parameter></function>\n</parameter>\n</function>",
    `Let me save that note.\n${consumedOpenerCall}`,
    `<function=NO_REPLY>\n<parameter=x>\nquiet\n${consumedOpenerCall}`,
  ])("detects a registered XML call whose <tool_call> opener was consumed: %j", (text) => {
    expect(detectToolCallShapedText(text, isExec, resolveCodeRanges)).toEqual({
      kind: "xml_tool_call",
      toolName: "exec",
    });
  });

  it.each([
    [
      "an unregistered tool",
      `${consumedOpenerCall.replace("=exec>", "=other>")}\n</tool_call>`,
      isExec,
    ],
    ["no registered tool list", `${consumedOpenerCall}\n</tool_call>`, undefined],
    ["a fenced example", `Example:\n\`\`\`xml\n${consumedOpenerCall}\n\`\`\``, isExec],
    ["prose after the call", `${consumedOpenerCall}\nThat is how the call looked.`, isExec],
    [
      "an inline mention",
      "The model wrote <function=exec><parameter=command>ls</parameter></function>",
      isExec,
    ],
    [
      "an unfinished fenced example",
      "Example:\n```xml\n<function=exec>\n<parameter=command>\npwd\n</parameter>\n</function>",
      isExec,
    ],
    [
      "an indented example",
      "Example:\n\n    <function=exec>\n    <parameter=command>\n    pwd\n    </parameter>\n    </function>",
      isExec,
    ],
    [
      "a fenced opener before a bare closing tag",
      "Format:\n```xml\n<function=exec>\n<parameter=command>\n```\nThen:\n</parameter>\n</function>",
      isExec,
    ],
    [
      "closing tags in an unfinished fence",
      "<function=exec>\n<parameter=command>\npwd\nIt ends with:\n```xml\n</parameter>\n</function>",
      isExec,
    ],
  ] as const)("ignores an opener-less XML call in %s", (_label, text, hasToolName) => {
    expect(detectToolCallShapedText(text, hasToolName, resolveCodeRanges)).toBeNull();
  });

  it("detects legacy uppercase TOOL_CALL assistant text", () => {
    expect(
      detectToolCallShapedText(
        '[TOOL_CALL]{tool => "web_search", args => {"query":"NET stock price"}}[/TOOL_CALL]',
      ),
    ).toEqual({ kind: "bracketed_tool_call", toolName: "web_search" });
  });

  it("ignores normal JSON and prose mentions", () => {
    expect(detectToolCallShapedText('{"status":"ok","message":"done"}')).toBeNull();
    expect(detectToolCallShapedText("Use tool_call tags only in examples.")).toBeNull();
    expect(detectToolCallShapedText("Use <tool_call> to invoke tools.")).toBeNull();
  });
});
