import { expect, it } from "vitest";
import { findMarkdownCodeRegions } from "../../markdown-core/src/reasoning-tags.js";
import {
  classifyPlainTextToolCall,
  detectToolCallShapedText,
  findOpenTextToolCallNames,
  findPlainTextToolCallName,
} from "./attempt.js";

const hasToolName = (name: string) => name === "write" || name === "read";
const call = '{"name":"write","arguments":{"path":"proof.txt","content":"OK"}}';
const fenced = `\`\`\`json\n${call}\n\`\`\``;
const definition =
  '{"name":"write","description":"Write a file","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}}}}';
const wrappedXml =
  "<tool_call><function=read><parameter=path>proof.txt</parameter></function></tool_call>";
const react = 'Action: read\nAction Input: {"path":"proof.txt"}';
const legacy = '[TOOL_CALL]{tool => "read", args => {"path":"proof.txt"}}[/TOOL_CALL]';
const replayed = '[tool call id=call_read name=read] {"path":"notes.txt"}';

it.each([
  [call, "write"],
  [`{"function_call":${call}}`, "write"],
  [`{"functionCall":${call}}`, "write"],
  ['{"name":"write","parameters":{"path":"proof.txt","content":"OK"}}', "write"],
  [fenced, "write"],
  [`I'll call write now.\n${fenced}`, "write"],
  [`I'll create the file now.\n${fenced}`, "write"],
  [`[{"function":{"name":"read","arguments":"{}"}}]`, "read"],
  ['{"tool_calls":[{"function":{"name":"read","arguments":{}}}]}', "read"],
  [
    '{"tool_calls":[{"function":{"name":"unregistered","arguments":{}}},{"function":{"name":"write","arguments":{}}}]}',
    "write",
  ],
  [`[{"tool_calls":[]},${call}]`, "write"],
  ['<invoke name="read"><parameter name="path">proof.txt</parameter></invoke>', "read"],
  ['read\n<invoke name="read"><parameter name="path">proof.txt</parameter></invoke>', "read"],
  [`<tool_call>${call}</tool_call>`, "write"],
  ["```xml\n<function=read><parameter=path>proof.txt</parameter></function>\n```", "read"],
  [wrappedXml, "read"],
  [
    "<function_call><function=read><parameter=path>proof.txt</parameter></function></function_call>",
    "read",
  ],
  [react, "read"],
  ["Action: read\r\nAction Input: proof.txt", "read"],
  [legacy, "read"],
  [replayed, "read"],
  [`[tool call id=call_other name=unregistered] {"nested":{"text":"} ]"}}\n${replayed}`, "read"],
])("recognizes a structured attempt: %s", (text, expected) =>
  expect(findPlainTextToolCallName(text, hasToolName)).toBe(expected),
);

it.each([
  "I will call write to create the file.",
  '{"name":"write","description":"an available tool"}',
  '{"name":"unregistered","arguments":{}}',
  definition,
  '{"name":"write","parameters":{"type":"object"}}',
  '{"name":"write","parameters":{"properties":{"path":{"type":"string"}},"required":["path"]}}',
  '{"type":"function","function":{"name":"write","description":"Write a file","parameters":{}}}',
  `Here is an example of the API:\n${fenced}`,
  `I'll show an example.\n${fenced}`,
  `I will describe the payload.\nIts path selects a file and content supplies its bytes.\n${fenced}`,
  `I'll create a representation of the request.\n${fenced}`,
  `I'll call unregistered now.\n${fenced}`,
  `${fenced}\nThis is an example; it has not run.`,
  `\`\`\`text\ncall write proof.txt\n\`\`\``,
  '```json\n{"name":"write","arguments":{}}',
  ...[wrappedXml, react, legacy, replayed].flatMap((text) => [
    text.replaceAll("read", "unregistered"),
    `Here is an example:\n${text}`,
    `Here is an example:\n\`\`\`\n${text}\n\`\`\``,
  ]),
  "<tool_call><function=read><parameter=path>proof.txt</parameter></function>",
  "<tool_call><function=read><parameter=path>proof.txt</parameter></function></function_call>",
  "Action: read",
  "Action: read\nAction Input:",
  'Action: read\nAction Input: {"path":"proof.txt"',
  'Action: read\nAction Input: ["proof.txt"',
  'Action: read\nAction Input: "proof.txt',
  'Action: read\nAction Input: {"path":"proof.txt"}\nObservation: example result',
  '[TOOL_CALL]{tool => "read", args => {}}',
  '[TOOL_CALL]{tool => "read"}[/TOOL_CALL]',
  "[tool call id=call_read name=read]",
  '[tool call id=call_read name=read] {"path":"notes.txt"',
  '[tool call id=call_read name=read] ["notes.txt"]',
  `${replayed}\nThe call above is how history shows a tool call.`,
  `${replayed}\n[tool result id=call_read name=read] contents`,
])("preserves prose, examples, and unknown tools: %s", (text) =>
  expect(findPlainTextToolCallName(text, hasToolName)).toBeUndefined(),
);

const historyCall = '[tool call id=r1 name=read] {"path":"notes.txt"}';
const historyPair = historyCall + "\n[tool result id=r1 name=read] A fixture result.";
it("preserves bounded native correction for a batch of bare replay calls", () => {
  expect(
    classifyPlainTextToolCall(
      historyCall + "\n" + historyCall.replace("id=r1", "id=r2"),
      new Set(["read"]),
      () => "read",
    ),
  ).toEqual({ name: "read" });
});
it.each([
  "Here is an example:\n" + historyPair,
  "```\n" + historyPair + "\n```",
  "> " + historyPair.replaceAll("\n", "\n> "),
  historyCall + "\nThis is how a call is represented.",
  historyPair.replace("result id=r1", "result id=r2"),
  historyPair.replace("name=read] A", "name=other] A"),
  historyPair.replace('{"path":"notes.txt"}', "{incomplete}"),
  historyCall.replace("name=read", "name=unavailable"),
])("keeps replay notation literal outside a standalone call or matching result: %s", (text) => {
  expect(
    classifyPlainTextToolCall(text, new Set(["read"]), (name) => (name === "read" ? name : null)),
  ).toBeUndefined();
});

const bareMinimaxInvoke =
  ']<]minimax[>[<invoke name="read">]<]minimax[>[<path>proof.txt]<]minimax[>[</path>]<]minimax[>[</invoke>';
const bareMinimaxInvokeAlt =
  '<]minimax[>[<invoke name="read"><]minimax[>[<path>proof.txt<]minimax[>[</path><]minimax[>[</invoke>';
const wrappedMinimaxInvoke = [
  "]<]minimax[>[<tool_call>",
  bareMinimaxInvoke,
  "]<]minimax[>[</tool_call>",
].join("\n");
const mixedWrappedMinimaxInvoke = ["<tool_call>", bareMinimaxInvoke, "</tool_call>"].join("\n");
const selfClosingBareMinimaxInvoke = ']<]minimax[>[<invoke name="read" />';
const wrappedMinimaxJson =
  ']<]minimax[>[<tool_call>{"name":"read","arguments":{"path":"proof.txt"}}]<]minimax[>[</tool_call>';

it.each([
  [bareMinimaxInvoke, "read"],
  [bareMinimaxInvokeAlt, "read"],
  [wrappedMinimaxInvoke, "read"],
  [mixedWrappedMinimaxInvoke, "read"],
  [wrappedMinimaxJson, "read"],
  [`${bareMinimaxInvoke}\n${bareMinimaxInvoke.replaceAll("read", "write")}`, "read"],
  [`I'll call read now.\n${bareMinimaxInvoke}`, "read"],
  [bareMinimaxInvoke.replace('name="read"', 'name="unregistered"'), undefined],
  [`${bareMinimaxInvoke}\nThe report is ready.\n${bareMinimaxInvoke}`, undefined],
  [`${selfClosingBareMinimaxInvoke}\nThe report is ready.\n${bareMinimaxInvoke}`, undefined],
  [
    `]<]minimax[>[<tool_call>\n${bareMinimaxInvoke}\nThe report is ready.\n${bareMinimaxInvoke}\n]<]minimax[>[</tool_call>`,
    undefined,
  ],
  [
    `I'll call read now.\n${bareMinimaxInvoke}\nThe report is ready.\n${bareMinimaxInvoke}`,
    undefined,
  ],
  [`Here is an example:\n${bareMinimaxInvoke}`, undefined],
  [`${bareMinimaxInvoke}\nThis is an example; it has not run.`, undefined],
  ["The literal ]<]minimax[>[ delimiter is not a tool call.", undefined],
])("classifies encoded MiniMax tool call: %s", (text, expected) =>
  expect(findPlainTextToolCallName(text, hasToolName)).toBe(expected),
);

it("uses only the current offered tool names", () => {
  expect(findPlainTextToolCallName(fenced, (name) => name === "read")).toBeUndefined();
});

it("keeps explanatory prefixes literal even with permissive name matching", () => {
  const matches = (name: string) => name === "write" || name.endsWith(".write");
  expect(
    findPlainTextToolCallName(`Example of functions.write\n${fenced}`, matches),
  ).toBeUndefined();
});

it.each([
  [`<TOOL_CALL>\n  ${call}  \n</tool_call>`, "write"],
  [`<tool_calls> ${call} </tool_calls>`, "write"],
  [`<tool_call>${call}</tool_calls>`, undefined],
  [`write\r\n\`\`\`json\r\n${call}\r\n\`\`\``, "write"],
  [`write\n~~~\n${call}\n\`\`\``, undefined],
])("keeps wrapper and fence boundaries: %j", (text, expected) =>
  expect(findPlainTextToolCallName(text, hasToolName)).toBe(expected),
);

it("names the tool in a legacy bracketed call", () => {
  expect(detectToolCallShapedText(`note ${legacy}`)).toEqual({
    kind: "bracketed_tool_call",
    toolName: "read",
  });
  expect(detectToolCallShapedText('[TOOL_CALL]{tool => "read"}')).toBeNull();
});

it("names the tool in a replay-notation call", () => {
  expect(detectToolCallShapedText(`note ${replayed}`)).toEqual({
    kind: "bracketed_tool_call",
    toolName: "read",
  });
  expect(detectToolCallShapedText("[tool call id=call_read name=read] done")).toBeNull();
});

it.each([
  [
    "a wrapper tag followed by blank characters",
    () => findPlainTextToolCallName(`<tool_call>${" \n".repeat(1_000)}x`, hasToolName),
    undefined,
  ],
  [
    "a fence-like line run",
    () => findPlainTextToolCallName(`M${"\n~~~\n\u0000".repeat(12_000)}`, hasToolName),
    undefined,
  ],
  [
    "repeated legacy openers",
    () => detectToolCallShapedText(`{${'[TOOL_CALL]{TOOL=>"G"'.repeat(950)}a`),
    null,
  ],
  [
    "repeated replay-notation openers",
    () => findPlainTextToolCallName("[tool call id=a name=read] {".repeat(8_000), hasToolName),
    undefined,
  ],
  [
    "an Action line before blank lines",
    () => detectToolCallShapedText(`Action: x${"\n".repeat(2_000)}y`),
    null,
  ],
] as const)("returns promptly for %s", (_label, run, expected) => {
  const started = performance.now();
  expect(run()).toBe(expected);
  expect(performance.now() - started).toBeLessThan(500);
});

const write = "<function=write>\n<parameter=x>";
const close = "\n</parameter>\n</function>";
const open = `<function=read>\n<parameter=x>\nx </parameter> y </function> z${close}`;
it.each([
  ["spread quoted tags", `Let me check.\n${open}\n</tool_call>`, ["read"]],
  ["every line-start opener", `<function=other>\n<parameter=x>\n${open}`, ["other", "read"]],
  ["an inline mention", `The token <function=write> is a header.\n${open}`, ["read"]],
  ["more than 16 fenced openers", `\`\`\`xml\n${`${write}\n`.repeat(17)}\`\`\`\n${open}`, ["read"]],
  ["CRLF lines", open.replaceAll("\n", "\r\n"), ["read"]],
  ["an earlier closing pair", `${open}\nAgain:\n${open}`, []],
  ["text after it", `${open}\nThat is all.`, []],
  ["a closing pair in prose", `${write}\nIt ends with </parameter></function>`, []],
  ["an open code fence", `\`\`\`xml\n${open}`, []],
  ["a header without a parameter", `<function=read>\nIt ends with:${close}`, []],
  ["a reply over the size limit", `${"x".repeat(256_000)}\n${open}`, []],
  ["more than 16 openers", `${`${write}\n`.repeat(16)}${open}`, []],
])("finds the calls still open at the end: %s", (_name, content, expected) => {
  expect(findOpenTextToolCallNames({ content }, findMarkdownCodeRegions)).toEqual(expected);
});

const parts = [
  "<function=read>",
  "<parameter=x>",
  "x",
  "</parameter>",
  "</function>",
  "</tool_call>",
];
it.each(
  parts.flatMap(
    (part, index) =>
      [
        [part, "plain", index, part],
        [part, "fenced", index, `\`\`\`xml\n${part}\n\`\`\``],
        [part, "indented", index, `\n    ${part}\n`],
        [part, "inline", index, `\`${part}\``],
      ] as const,
  ),
)("reads %s only outside code: %s", (part, layout, index, code) => {
  const content = parts.with(index, code).join("\n");
  expect(findOpenTextToolCallNames({ content }, findMarkdownCodeRegions)).toEqual(
    part === "x" || layout === "plain" ? ["read"] : [],
  );
});
