import { describe, expect, it } from "vitest";
import { formatValidationErrors, validateSessionGitHubActionParams as validate } from "./index.js";

const base = { action: "create_issue", sessionKey: "agent:main:main", title: "A title" };

describe("session GitHub action validation diagnostics", () => {
  it("names the create_issue body limit instead of prepare_pr/inspect_pr constraints", () => {
    const body = "x".repeat(8 * 1024 + 1);
    expect(validate({ ...base, body })).toBe(false);
    const message = formatValidationErrors(validate.errors);
    expect(message).toContain("/body");
    expect(message).toContain("8192");
    expect(message).not.toContain("pullRequestUrl");
  });

  it("accepts a body at the documented limit", () => {
    expect(validate({ ...base, body: "x".repeat(8 * 1024) })).toBe(true);
  });

  it("reports create_issue title and required-field failures against their own fields", () => {
    expect(validate({ ...base, title: "line\nbreak" })).toBe(false);
    const titleError = formatValidationErrors(validate.errors);
    expect(titleError).toContain("/title");
    expect(titleError).not.toContain("pullRequestUrl");

    expect(validate({ action: "create_issue", sessionKey: "agent:main:main" })).toBe(false);
    const missing = formatValidationErrors(validate.errors);
    expect(missing).toContain("required property 'title'");
    expect(missing).not.toContain("pullRequestUrl");
  });

  it("keeps validating other actions and unknown actions", () => {
    expect(
      validate({
        action: "edit",
        sessionKey: "agent:main:main",
        pullRequestUrl: "https://github.com/openclaw/openclaw/pull/1",
        body: "x".repeat(64 * 1024),
      }),
    ).toBe(true);
    expect(validate({ ...base, action: "no_such_action" })).toBe(false);
    expect(formatValidationErrors(validate.errors)).toContain("/action");
  });
});
