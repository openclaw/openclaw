import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parseDocsDocument } from "../../scripts/lib/docs-markdown.mjs";

it("keeps the CLI install check runnable before onboarding", async () => {
  const guide = await readFile("docs/install/index.md", "utf8");
  const { tokens } = parseDocsDocument(guide);
  const section = tokens.findIndex((token) => token.attrGet("id") === "verify-the-install");
  expect(section).toBeGreaterThanOrEqual(0);
  const first = tokens
    .slice(section + 1)
    .find((token) => token.type === "fence" || token.type === "heading_open");
  expect(first?.content.trim()).toBe("openclaw --version");
});
