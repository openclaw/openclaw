import { promises as fs } from "node:fs";
import path from "node:path";
import { API } from "typescript/sync";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  findChannelAgnosticBoundaryViolations as scanBoundary,
  findAcpUserFacingChannelNameViolations as scanUserText,
  findChannelCoreReverseDependencyViolations as scanReverseDeps,
  findSystemMarkLiteralViolations as scanSystemMark,
  findTopicGrammarViolations as scanTopic,
  main,
} from "../../scripts/check-channel-agnostic-boundaries.mts";
import {
  createNativeTypeScriptParser,
  resolveInstalledNativeTypeScriptCompiler,
} from "../../scripts/lib/native-typescript.mts";
import * as guardUtils from "../../scripts/lib/ts-guard-utils.mts";

const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());

it.each([
  ['const value = ":topic:";', true],
  ['const value = ":ToPiC:";', true],
  [String.raw`const value = "\x3atopic:";`, true],
  ["const value = `\\u003atopic:`;", true],
  ["const value = /:topic:/;", true],
  ['const value = "ordinary text";', false],
  ["// :topic: is only a comment", false],
])("retains topic diagnostics through the command scan (%s)", async (content, expected) => {
  const file = path.resolve("channel-topic-fixture.ts");
  const previousExitCode = process.exitCode;
  const collect = vi.spyOn(guardUtils, "collectTypeScriptFilesFromRoots").mockResolvedValue([file]);
  const read = vi.spyOn(fs, "readFile").mockResolvedValue(content);
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await main();
    expect(
      output.mock.calls.flat().some((line) => String(line).startsWith("- core-topic-grammar ")),
    ).toBe(expected);
    expect(process.exitCode).toBe(expected ? 1 : previousExitCode);
  } finally {
    process.exitCode = previousExitCode;
    output.mockRestore();
    read.mockRestore();
    collect.mockRestore();
  }
});

function parseFixture(content: string) {
  return parser.parseSourceFile("source.ts", content);
}

function expectViolation(scan: typeof scanBoundary, source: string, reason: string, line = 1) {
  expect(scan(parseFixture(source))).toEqual([{ line, reason }]);
}

describe("check-channel-agnostic-boundaries", () => {
  it.each([
    [
      '\nif (channel === "discord") { return true; }',
      scanBoundary,
      'compares with channel id literal (channel === "discord")',
    ],
    [
      '\nconst payload = { channel: "telegram" };',
      scanBoundary,
      'assigns channel id literal to "channel" ("telegram")',
    ],
    [
      '\nexport { resolveThreadBindingIntroText } from "../discord/monitor/thread-bindings.messages.js";',
      scanReverseDeps,
      're-exports channel module "../discord/monitor/thread-bindings.messages.js"',
    ],
    [
      '\nconst line = "⚙️ Thread bindings enabled.";',
      scanSystemMark,
      'hardcoded system mark literal ("⚙️ Thread bindings enabled.")',
    ],
    [
      "\nconst enabled = cfg.channels.discord;",
      scanBoundary,
      'references config path "channels.discord"',
    ],
  ] as const)("rejects %s", (source, scan, reason) => {
    expectViolation(scan, source, reason, 2);
  });

  it("allows the platform abort utility while retaining Signal directory checks", () => {
    expect(
      scanBoundary(parseFixture('import { isAbortError } from "../../infra/abort-signal.js";')),
    ).toEqual([]);
    expectViolation(
      scanBoundary,
      'import "../signal/infra/abort-signal.js";',
      'imports channel module "../signal/infra/abort-signal.js"',
    );
  });

  it("user-facing text mode ignores channel names in import specifiers", () => {
    expect(
      scanUserText(parseFixture('import { x } from "../discord/monitor/thread-bindings.js";')),
    ).toStrictEqual([]);
  });

  it.each([
    [
      'import * as bindings from "../discord/monitor/thread-bindings.js";',
      'imports channel module "../discord/monitor/thread-bindings.js"',
    ],
    [
      'await import /* gap */ ("../discord/private.js", { with: { type: "json" } });',
      'dynamically imports channel module "../discord/private.js"',
    ],
    ['require("../telegram/private.js");', 'imports channel module "../telegram/private.js"'],
    [
      'new URL("../slack/private.js", import.meta.url);',
      'imports channel module "../slack/private.js"',
    ],
    [
      'type PrivateModule = typeof import("../signal/private.js");',
      'dynamically imports channel module "../signal/private.js"',
    ],
  ])("flags %s in protected channel-independent sources", (source, reason) => {
    expectViolation(scanBoundary, source, reason);
  });
});

it.each(["source.ts", "source.tsx", "broken.ts"])(
  "keeps all boundary rules equivalent with standalone syntax parsing (%s)",
  (fileName) => {
    const lines = [
      String.raw`import value from "../dis\u0063ord/private.js";`,
      'export { value } from "../telegram/private.js";',
      'type Value = import("../signal/private.js").Value;',
      'const required = require("../whatsapp/private.js");',
      'const resource = new URL("../slack/private.js", import.meta.url);',
      String.raw`const access = cfg.chann\u0065ls.t\u0065legram;`,
      'const options = { channel: "discord" };',
      'const notice = "Slack ⚙️ :topic:";',
      "const pattern = /:topic:/;",
      "const message = `heading ${access} :topic:`;",
      '@mark("matrix")',
      "class Example {}",
    ];
    if (fileName.endsWith(".tsx")) {
      lines.push('const view = <section title="telegram">{":topic:"}</section>;');
    } else if (fileName === "broken.ts") {
      lines.push('const incomplete = { channel: "telegram",');
    }
    const content = "\uFEFF" + lines.join("\r\n");
    const configured = parser.parseSourceFile(fileName, content);
    const syntax = new API({ tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable });
    try {
      using standalone = syntax.createSourceFile(fileName, content);
      expect(standalone.sourceFile.languageVariant).toBe(configured.languageVariant);
      expect(scanBoundary(standalone.sourceFile)).toContainEqual({
        line: 1,
        reason: 'imports channel module "../discord/private.js"',
      });
      expect(scanBoundary(standalone.sourceFile)).toContainEqual({
        line: 6,
        reason: 'references config path "channels.telegram"',
      });
      for (const scan of [scanBoundary, scanReverseDeps, scanUserText, scanSystemMark, scanTopic]) {
        const expected = scan(configured);
        expect(expected.length).toBeGreaterThan(0);
        expect(scan(standalone.sourceFile)).toEqual(expected);
      }
    } finally {
      syntax.close();
    }
  },
);
