import { describe, expect, it } from "vitest";
import { isOptionalTopLevelSettleWake } from "./reply-completion.js";

const settle = { kind: "inter_session", sourceTool: "subagent_settle" } as const;

describe("isOptionalTopLevelSettleWake", () => {
  it("accepts a top-level settle wake whose reply is optional", () => {
    expect(
      isOptionalTopLevelSettleWake({ inputProvenance: settle, sessionKey: "agent:main:main" }),
    ).toBe(true);
  });

  it.each([
    ["a sub-agent requester", { inputProvenance: settle, sessionKey: "agent:main:subagent:a" }],
    [
      "a nested sub-agent requester",
      { inputProvenance: settle, sessionKey: "agent:main:subagent:a:subagent:b" },
    ],
    [
      "a wake that requires a reply",
      {
        inputProvenance: settle,
        sessionKey: "agent:main:main",
        terminalReplyExpectation: "required" as const,
      },
    ],
    [
      "another completion source",
      {
        inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce" } as const,
        sessionKey: "agent:main:main",
      },
    ],
    ["a user turn", { inputProvenance: { kind: "external_user" } as const, sessionKey: "main" }],
  ])("rejects %s", (_name, params) => {
    expect(isOptionalTopLevelSettleWake(params)).toBe(false);
  });
});
