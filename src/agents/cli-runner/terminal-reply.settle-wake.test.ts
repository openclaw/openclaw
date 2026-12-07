// A CLI settle wake that owes no reply stays silent when it ends on NO_REPLY (embedded parity).
import { describe, expect, it } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

const STATUS = "Check A is done (alpha-ok). B and C are still running, so I'll wait for them.";
const settle = { kind: "inter_session", sourceTool: "subagent_settle" } as const;

function prepare(
  text: string,
  params: {
    sessionKey: string;
    inputProvenance: { kind: "inter_session"; sourceTool: string } | { kind: "external_user" };
    terminalReplyExpectation?: "required";
  },
) {
  const context = buildPreparedCliRunContext({ provider: "claude-cli" });
  Object.assign(context.params, params);
  const prepared = prepareCliRunTerminalReply(context, { text });
  return { text: prepared.text, disposition: prepared.terminalReply.disposition };
}

describe("CLI optional settle wake terminal reply", () => {
  it("is silent when the reply's last line is NO_REPLY", () => {
    expect(
      prepare(`${STATUS}\n\nNO_REPLY`, { inputProvenance: settle, sessionKey: "agent:main:main" }),
    ).toEqual({ text: "", disposition: "silent" });
  });

  it.each([
    ["a user turn", { inputProvenance: { kind: "external_user" }, sessionKey: "agent:main:main" }],
    [
      "a settle wake that owes a reply",
      {
        inputProvenance: settle,
        sessionKey: "agent:main:main",
        terminalReplyExpectation: "required",
      },
    ],
    ["a subagent requester", { inputProvenance: settle, sessionKey: "agent:main:subagent:a" }],
  ] as const)("delivers the text before a final NO_REPLY line in %s", (_name, params) => {
    expect(prepare(`${STATUS}\n\nNO_REPLY`, params)).toEqual({
      text: STATUS,
      disposition: "visible",
    });
  });
});
