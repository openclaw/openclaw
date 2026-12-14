import { afterEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createAcpTurnToolLoopback } from "./turn-tool-loopback.js";

const opened = vi.hoisted(() => [] as Array<{ senderIsOwner?: boolean }>);

vi.mock("../agents/harness/host-tool-loopback.js", () => ({
  openHarnessToolLoopback: async (params: { attempt: { senderIsOwner?: boolean } }) => {
    opened.push({ senderIsOwner: params.attempt.senderIsOwner });
    return undefined;
  },
}));

afterEach(() => {
  opened.length = 0;
});

const admin = () =>
  createTestOperatorAuthority({ profileId: "operator", scopes: ["operator.admin"] });
const write = () =>
  createTestOperatorAuthority({ profileId: "operator", scopes: ["operator.write"] });

it.each([
  ["its own owner grant", admin, undefined, true],
  ["its own non-owner grant over a same-chat owner", write, admin, false],
  ["a delegated admission without its own grant", undefined, undefined, false],
  ["a same-chat owner beside an admission without its own grant", undefined, admin, true],
  ["a same-chat non-owner beside an admission without its own grant", undefined, write, false],
] as const)(
  "derives loopback owner status from %s",
  async (_name, admitted, sameChat, expected) => {
    const admission = prepareSystemAgentRunAdmission(
      {},
      "acp-loopback-owner",
      "main",
      "acp.test",
      undefined,
      admitted?.(),
    );
    try {
      const admittedRunContext = await admission.admit("acp");
      const binder = createAcpTurnToolLoopback({
        admittedRunContext,
        runId: "acp-loopback-owner",
        config: {},
        agentId: "main",
        sessionKey: "agent:main:acp:chat",
        sameChatOperatorAuthority: sameChat?.(),
        requester: { channel: "webchat" },
        isActive: () => true,
      });
      const bound = binder.bind({
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      await expect(bound.open({ tools: "openclaw" })).resolves.toBeUndefined();
      expect(opened).toEqual([{ senderIsOwner: expected }]);
    } finally {
      admission.close();
    }
  },
);
