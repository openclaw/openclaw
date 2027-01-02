import { expect, it } from "vitest";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import {
  parseSystemdEnvAssignments,
  parseSystemdExecStart,
  replaceSystemdServiceExecStart,
} from "./systemd-unit.js";

it("decodes systemd C-style, byte, and Unicode escapes in ExecStart", () => {
  expect(
    parseSystemdExecStart(
      String.raw`Open\x20Claw Open\040Claw Open\u0020Claw Open\U00000020Claw 'a\sb' "\x23\x09" \a\b\f\n\r\t\v \xc3\xa9 \303\251 "\xc3""\xa9" \303"\xa9" \U0001f99e a\\x20b \"q\" \'s\'`,
    ),
  ).toEqual([
    "Open Claw",
    "Open Claw",
    "Open Claw",
    "Open Claw",
    "a b",
    "#\t",
    "\u0007\b\f\n\r\t\v",
    "é",
    "é",
    "é",
    "é",
    "🦞",
    String.raw`a\x20b`,
    '"q"',
    "'s'",
  ]);
  expect(
    parseSystemdExecStart(
      `${String.raw`\; "\;" '\;' a\;b \\; \;x --name="A\sB C" "foo bar"\x20baz \;`}\u00a0x`,
    ),
  ).toEqual([
    ";",
    String.raw`\;`,
    String.raw`\;`,
    String.raw`a\;b`,
    String.raw`\;`,
    String.raw`\;x`,
    "--name=A B C",
    "foo bar baz",
    `${String.raw`\;`}\u00a0x`,
  ]);
});

it("preserves rejected or unknown escapes verbatim while keeping other modes unchanged", () => {
  const input = String.raw`\x2\xZZ\x00\000\04\400\u0000\ud800\U00110000\U0000fffe\q\x20`;
  expect(parseSystemdExecStart(input)).toEqual([
    String.raw`\x2\xZZ\x00\000\04\400\u0000\ud800\U00110000\U0000fffe\q `,
  ]);
  expect(
    parseSystemdExecStart(`${String.raw`\x20\xff\x20 \xc3\xa9\xff \xff\xc3\xa9 trail\\ trail`}\\`),
  ).toEqual([String.raw` \xff `, String.raw`é\xff`, String.raw`\xffé`, "trail\\", "trail\\"]);
  expect(
    parseSystemdEnvAssignments(String.raw`KEEP=a\nb TRAIL=foo\s LIT=a\\x20b`).map((e) => e.value),
  ).toEqual(["anb", "foos", String.raw`a\x20b`]);
  expect(splitArgsPreservingQuotes(input)).toEqual([input]);
  expect(splitArgsPreservingQuotes(input, { escapeMode: "backslash-quote-only" })).toEqual([input]);
});

it("preserves mixed quoted, newline-escaped, and unknown tokens when replacing ExecStart", () => {
  expect(
    replaceSystemdServiceExecStart(
      String.raw`[Service]
ExecStart=/usr/bin/node /old/index.js --name="A\sB C" "foo bar"\x20baz "foo bar"\nend "\xc3""\xa9"\nend \x20 \040 \; \q`,
      [
        "/usr/bin/node",
        "/new/launcher.mjs",
        "--name=A B C",
        "foo bar baz",
        "foo bar\nend",
        "é\nend",
        " ",
        " ",
        ";",
        String.raw`\q`,
      ],
      (word) => word,
    ),
  ).toBe(String.raw`[Service]
ExecStart=/usr/bin/node /new/launcher.mjs --name="A\sB C" "foo bar"\x20baz "foo bar"\nend "\xc3""\xa9"\nend \x20 \040 \; \q`);
});
