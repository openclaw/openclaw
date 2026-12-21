import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("GitHub identity issue-filing documentation", () => {
  const docs = fs.readFileSync(
    path.join(process.cwd(), "docs/gateway/config-tools/github-identity.md"),
    "utf8",
  );
  const issueSection = docs
    .split("## File an issue from a project conversation")[1]
    ?.split("\n## ")[0];

  it("links the issue-filing section to the canonical project registration instructions", () => {
    expect(issueSection).toBeDefined();
    expect(issueSection).toMatch(
      /\]\(\/web\/control-ui\/sessions-and-sidebar#register-an-existing-repository\)/u,
    );
    expect(issueSection).toMatch(/Projects tab/u);
    expect(issueSection).toMatch(/projects\.register/u);
  });

  it("names the registration anchor in the sessions and sidebar page", () => {
    const sidebar = fs.readFileSync(
      path.join(process.cwd(), "docs/web/control-ui/sessions-and-sidebar.md"),
      "utf8",
    );
    expect(sidebar).toMatch(/<a id="register-an-existing-repository" \/>/u);
    expect(sidebar).toMatch(/projects\.register/u);
  });
});
