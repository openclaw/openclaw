import { afterEach, expect, it, vi } from "vitest";
import {
  prepareAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";

const granted = vi.hoisted(() => [] as Array<boolean | undefined>);

// mock-isolation: the real module starts a Gateway MCP loopback server.
vi.mock("../agents/harness/host-tool-loopback.js", () => ({
  openHarnessToolLoopback: async (params: { attempt: { senderIsOwner?: boolean } }) => {
    granted.push(params.attempt.senderIsOwner);
    return {
      url: "http://127.0.0.1:9/mcp",
      headers: { Authorization: "Bearer turn" },
      toolNames: [],
      close: async () => {},
    };
  },
}));

const { createAcpTurnToolLoopback } = await import("./turn-tool-loopback.js");

const admissions: Array<{ close: () => void }> = [];
afterEach(() => {
  granted.length = 0;
  admissions.splice(0).forEach((admission) => admission.close());
});

async function openWith(params: {
  operator?: "admin" | "write";
  channelOwner?: boolean;
  sessionKey?: string;
  spawnedBy?: string;
  opens?: number;
}) {
  const operatorAuthority: AdmittedRunOperatorAuthority | undefined =
    params.operator &&
    createTestOperatorAuthority({
      profileId: "operator",
      scopes: [params.operator === "admin" ? "operator.admin" : "operator.write"],
    });
  const admission = prepareAgentRunAdmission({
    cfg: {},
    operationalRunInstance: createOperationalRunInstanceRef("run-1"),
    facts: {
      runId: "run-1",
      agentId: "main",
      ingress: { kind: "system", boundary: "acp-turn-tool-loopback", state: "present" },
    },
    operatorAuthority,
  });
  admissions.push(admission);
  const resolveChannelSenderIsOwner = vi.fn(async () => params.channelOwner === true);
  const binder = createAcpTurnToolLoopback({
    admittedRunContext: await admission.admit("gateway", "acp-turn-tool-loopback"),
    runId: "run-1",
    config: {},
    agentId: "main",
    sessionKey: params.sessionKey ?? "agent:main:telegram:direct:owner",
    spawnedBy: params.spawnedBy,
    ...(params.channelOwner === undefined ? {} : { resolveChannelSenderIsOwner }),
    requester: { channel: "telegram", senderId: "sender" },
    isActive: () => true,
  });
  const attempt = binder.bind({ signal: new AbortController().signal, assertCurrent: () => {} });
  for (let index = 0; index < (params.opens ?? 1); index += 1) {
    await attempt.open({ tools: index % 2 === 0 ? "openclaw" : "plugin" });
  }
  await attempt.close();
  return { granted: [...granted], resolved: resolveChannelSenderIsOwner.mock.calls.length };
}

it.each([
  ["a channel owner", { channelOwner: true }, true],
  ["a channel non-owner", { channelOwner: false }, false],
  [
    "a channel owner under a non-owner operator ceiling",
    { channelOwner: true, operator: "write" },
    false,
  ],
  [
    "a channel non-owner beside an owner operator",
    { channelOwner: false, operator: "admin" },
    false,
  ],
  ["a cross-session turn with an owner operator", { operator: "admin" }, true],
  ["a cross-session turn without an operator", {}, false],
  [
    "a channel owner steering a spawned child",
    { channelOwner: true, spawnedBy: "agent:main:main" },
    false,
  ],
  [
    "a channel owner in a subagent session",
    { channelOwner: true, sessionKey: "agent:main:subagent:child" },
    false,
  ],
] as const)("grants %s the matching owner decision", async (_name, params, expected) => {
  expect((await openWith(params)).granted).toEqual([expected]);
});

it("resolves the channel owner decision once per turn and never for a child", async () => {
  expect(await openWith({ channelOwner: true, opens: 2 })).toEqual({
    granted: [true, true],
    resolved: 1,
  });
  granted.length = 0;
  expect(
    await openWith({ channelOwner: true, spawnedBy: "agent:main:main", opens: 2 }),
  ).toMatchObject({ resolved: 0 });
});
