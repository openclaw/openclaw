import chalk from "chalk";
import { describe, expect, it, onTestFinished } from "vitest";
import { normalizeTestText } from "../../../test/helpers/normalize-text.js";
import { createTuiReferences } from "../tui-references.js";
import { ChatLog } from "./chat-log.js";
import { MarkdownMessageComponent } from "./markdown-message.js";

describe("user Markdown message", () => {
  it("decorates loaded history when the catalog arrives and forgets stale references", () => {
    const level = chalk.level;
    chalk.level = 3;
    onTestFinished(() => {
      chalk.level = level;
    });
    const log = new ChatLog();
    const text = "Ask @review about $check. Keep `@review` literal.";
    log.addUser(text);
    const before = log.render(90).join("\n");
    const refs = createTuiReferences(
      [{ name: "status" }],
      [{ name: "check", source: "skill", skillReferenceable: true, description: "Verify" }],
      [{ id: "review" }],
    );
    log.setReferences(refs);
    const after = log.render(90).join("\n");
    expect(after).not.toBe(before);
    expect(normalizeTestText(after)).toBe(normalizeTestText(before));
    expect(after).toMatch(/\[1m[^@]*@review/u);
    expect(after).toMatch(/\[1m[^$]*\$check/u);
    expect(refs.highlight("/status now")).not.toBe("/status now");
    for (const raw of [
      "me@review",
      "> ask @review",
      "@review/file",
      "@review.txt",
      "https://test/@review",
      "`$check`",
      "\\$check",
      "```\n@review\n```",
      "!echo $check",
      "$unknown",
      "$CHECK",
      "/status.txt",
    ]) {
      expect(refs.highlight(raw)).toBe(raw);
    }
    log.setReferences(createTuiReferences([], [], []));
    expect(log.render(90).join("\n")).toBe(before);
  });

  it("preserves ordered-list markers and backslash escapes", () => {
    const message = new MarkdownMessageComponent(
      "user",
      String.raw`7. first
9. second

Escaped \*literal\*`,
    );

    const rendered = message.render(80).map(normalizeTestText).join("\n");

    expect(rendered).toContain("7. first");
    expect(rendered).toContain("9. second");
    expect(rendered).toContain(String.raw`\*literal\*`);
  });
});
