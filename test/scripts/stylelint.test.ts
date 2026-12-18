import path from "node:path";
import stylelint from "stylelint";
import { expect, it } from "vitest";

it("allows selector lists while rejecting broad :has() invalidation", async () => {
  const { results } = await stylelint.lint({
    configFile: path.resolve("config/stylelint.config.mjs"),
    codeFilename: path.resolve("ui/src/styles/example.css"),
    code: [
      ":is(.first, .second) { color: red; }",
      ":where(.first, .second) { color: blue; }",
      "body:has(.item) .target { color: red; }",
    ].join("\n"),
  });
  expect(results[0]?.warnings.map(({ line, rule }) => ({ line, rule }))).toEqual([
    { line: 3, rule: "selector-disallowed-list" },
  ]);
});
