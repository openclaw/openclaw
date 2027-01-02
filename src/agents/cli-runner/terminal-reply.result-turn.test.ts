import { describe, expect, it } from "vitest";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

const STATUS = "Check A is done (alpha-ok). B and C are still running, so I'll wait for them.";
const helperResult = {
  kind: "internal_system",
  sourceTool: "exec",
  sourceRole: "subagent",
} as const;

function prepare(
  text: string,
  params: {
    sessionKey: string;
    inputProvenance: InputProvenance;
    terminalReplyExpectation?: "required";
  },
) {
  const context = buildPreparedCliRunContext({ provider: "claude-cli" });
  Object.assign(context.params, params);
  const prepared = prepareCliRunTerminalReply(context, { text });
  return { text: prepared.text, disposition: prepared.terminalReply.disposition };
}

describe("CLI reply to a helper's result that needs no answer", () => {
  it("is silent when the reply's last line is NO_REPLY", () => {
    expect(
      prepare(`${STATUS}\n\nNO_REPLY`, {
        inputProvenance: helperResult,
        sessionKey: "agent:main:main",
      }),
    ).toEqual({ text: "", disposition: "silent" });
  });

  it.each([
    ["a user turn", { inputProvenance: { kind: "external_user" }, sessionKey: "agent:main:main" }],
    [
      "a helper's result that needs an answer",
      {
        inputProvenance: helperResult,
        sessionKey: "agent:main:main",
        terminalReplyExpectation: "required",
      },
    ],
    [
      "a subagent requester",
      { inputProvenance: helperResult, sessionKey: "agent:main:subagent:a" },
    ],
  ] as const)("delivers the text before a final NO_REPLY line in %s", (_name, params) => {
    expect(prepare(`${STATUS}\n\nNO_REPLY`, params)).toEqual({
      text: STATUS,
      disposition: "visible",
    });
  });
});
