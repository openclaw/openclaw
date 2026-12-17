import { afterEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createAcpTurnToolLoopback } from "./turn-tool-loopback.js";

const opened = vi.hoisted(() => [] as Array<{ senderIsOwner?: boolean }>);

vi.mock("../agents/harness/host-tool-loopback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness/host-tool-loopback.js")>()),
  openHarnessToolLoopback: async (params: { attempt: { senderIsOwner?: boolean } }) => {
    opened.push(params.attempt);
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
  ["an owner grant", admin, true],
  ["a non-owner grant", write, false],
  ["a delegated admission without its own grant", undefined, false],
] as const)(
  "derives loopback owner status only from the admitted run with %s",
  async (_name, admitted, expected) => {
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
      const names = ["read"];
      const binder = createAcpTurnToolLoopback({
        admittedRunContext,
        runId: "acp-loopback-owner",
        config: {},
        agentId: "main",
        sessionKey: "agent:main:acp:chat",
        toolsAllow: { mode: "exact", allow: names },
        requester: { channel: "webchat" },
        isActive: () => true,
      });
      names.push("write");
      const bound = binder.bind({
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      await expect(bound.open({ tools: "openclaw" })).resolves.toBeUndefined();
      expect(opened).toMatchObject([
        {
          senderIsOwner: expected,
          toolsAllow: [],
          exactToolGrant: { mode: "exact", allow: ["read"] },
        },
      ]);
    } finally {
      admission.close();
    }
  },
);
