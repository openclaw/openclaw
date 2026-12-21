import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parseDocsDocument } from "../../scripts/lib/docs-markdown.mjs";

it("keeps the CLI install check runnable before onboarding", async () => {
  const guide = await readFile("docs/install/index.md", "utf8");
  const checks = parseDocsDocument(guide).tokens.filter(
    (token) => token.type === "fence" && token.content.includes("openclaw --version"),
  );
  expect(checks.length).toBeGreaterThan(0);
  for (const check of checks) {
    expect(check.content).not.toMatch(/openclaw (?:doctor|gateway status)/);
  }
});
