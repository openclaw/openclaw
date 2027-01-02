import { describe, expect, it } from "vitest";
import { isOptionalSubagentResultTurn } from "./reply-completion.js";

const helperResult = {
  kind: "internal_system",
  sourceTool: "exec",
  sourceRole: "subagent",
} as const;

describe("isOptionalSubagentResultTurn", () => {
  it("accepts a helper's result that needs no answer", () => {
    expect(
      isOptionalSubagentResultTurn({
        inputProvenance: helperResult,
        sessionKey: "agent:main:main",
      }),
    ).toBe(true);
  });

  it.each([
    [
      "a sub-agent requester",
      { inputProvenance: helperResult, sessionKey: "agent:main:subagent:a" },
    ],
    [
      "a nested sub-agent requester",
      { inputProvenance: helperResult, sessionKey: "agent:main:subagent:a:subagent:b" },
    ],
    [
      "a wake that requires a reply",
      {
        inputProvenance: helperResult,
        sessionKey: "agent:main:main",
        terminalReplyExpectation: "required" as const,
      },
    ],
    [
      "another completion source",
      {
        inputProvenance: { kind: "internal_system", sourceTool: "exec" } as const,
        sessionKey: "agent:main:main",
      },
    ],
    ["a user turn", { inputProvenance: { kind: "external_user" } as const, sessionKey: "main" }],
  ])("rejects %s", (_name, params) => {
    expect(isOptionalSubagentResultTurn(params)).toBe(false);
  });
});
