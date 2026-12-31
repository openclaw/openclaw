import { afterEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createAcpTurnToolLoopback } from "./turn-tool-loopback.js";

const opened = vi.hoisted(
  () =>
    [] as Array<{
      attempt: { senderIsOwner?: boolean };
      getCurrentUserMessages?: () => readonly unknown[];
    }>,
);

vi.mock("../agents/harness/host-tool-loopback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness/host-tool-loopback.js")>()),
  openHarnessToolLoopback: async (params: {
    attempt: { senderIsOwner?: boolean };
    getCurrentUserMessages?: () => readonly unknown[];
  }) => {
    opened.push({
      attempt: params.attempt,
      getCurrentUserMessages: params.getCurrentUserMessages,
    });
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
      expect(opened.map((entry) => entry.attempt)).toMatchObject([
        {
          senderIsOwner: expected,
          toolsAllow: [],
          exactToolGrant: { mode: "exact", allow: ["read"] },
        },
      ]);
      expect(opened[0]?.getCurrentUserMessages).toBeUndefined();
    } finally {
      admission.close();
    }
  },
);

it("forwards persisted user messages to harness loopback when a recorder is provided", async () => {
  const admission = prepareSystemAgentRunAdmission(
    {},
    "acp-loopback-excerpt",
    "main",
    "acp.test",
    undefined,
    admin(),
  );
  try {
    const admittedRunContext = await admission.admit("acp");
    const persisted = {
      role: "user" as const,
      content: "Use staging cluster for dry runs.",
      timestamp: 1_700_000_000_000,
    };
    const state: { committed?: typeof persisted } = {};
    const binder = createAcpTurnToolLoopback({
      admittedRunContext,
      runId: "acp-loopback-excerpt",
      config: {},
      agentId: "main",
      sessionKey: "agent:main:acp:chat",
      userTurnTranscriptRecorder: {
        getPersistedMessage: () => state.committed,
      } as never,
      requester: { channel: "webchat" },
      isActive: () => true,
    });
    const bound = binder.bind({
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    await bound.open({ tools: "openclaw" });
    expect(typeof opened[0]?.getCurrentUserMessages).toBe("function");
    expect(opened[0]?.getCurrentUserMessages?.()).toEqual([]);
    state.committed = persisted;
    expect(opened[0]?.getCurrentUserMessages?.()).toEqual([persisted]);
  } finally {
    admission.close();
  }
});
