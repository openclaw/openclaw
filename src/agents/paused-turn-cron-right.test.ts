import { AsyncResource } from "node:async_hooks";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { CronCreatorAuthorityCapability } from "../gateway/cron-creator-authority-grant.types.js";
import * as agentRuns from "../infra/agent-run-registry.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "./admitted-run-context.test-support.js";
import * as cronContext from "./cron-creator-authority-context.js";
import { createRequesterYieldCallback } from "./openclaw-tools.requester-yield.js";
import { dropCronRight, keepCronRight, resumeCronRight } from "./paused-turn-cron-right.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";

// mock-isolation: one waiting helper without a stored run.
vi.mock("./subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagents/registry/subagent-registry.js")>()),
  markRequesterTurnYielded: async () => 1,
  claimSubagentYield: async () => "nothing-pending",
}));

const chat = { agentId: "main", sessionKey: "agent:main:control-ui" };
const session: SessionEntry = {
  sessionId: "requester-session",
  lifecycleRevision: "original",
  updatedAt: 1,
};
let state: OpenClawTestState;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
});
afterAll(() => state.cleanup());
beforeEach(() => replaceSessionEntry(chat, session));
afterEach(() => {
  dropCronRight(chat.sessionKey);
});

const ownerRight = (runId: string, isCurrent?: () => boolean) =>
  cronContext.createCronCreatorAuthorityCapability(
    runId,
    { kind: "unknown" },
    { source: "channel-owner" },
    isCurrent,
  )!;

async function inRun<T>(
  runId: string,
  work: () => Promise<T>,
  right: CronCreatorAuthorityCapability = ownerRight(runId),
) {
  const { operationalRunInstance } = createTestAdmittedRunContext(runId);
  const approvalAuthority = agentRuns.claimAgentRunDelegatedAuthority(operationalRunInstance);
  agentRuns.registerAgentRunContext(runId, { ...chat, sessionId: session.sessionId });
  try {
    return await cronContext.runWithCronCreatorAuthorityCapability(right, () =>
      withGatewayToolCallerIdentity(
        {
          ...chat,
          operationalRunInstance,
          approvalAuthority,
          receiptAuthority: () => {
            if (!agentRuns.validateAgentRunDelegatedAuthority(approvalAuthority)) {
              throw new Error("agent tool caller authority is no longer active");
            }
          },
        },
        work,
      ),
    );
  } finally {
    agentRuns.releaseAgentRunDelegatedAuthority(approvalAuthority);
    agentRuns.clearAgentRunContext(runId);
  }
}

const keep = (runId: string) => keepCronRight({ runId, ...chat });
const resume = (options: Partial<Parameters<typeof resumeCronRight>[0]> = {}) =>
  resumeCronRight({
    ...chat,
    runId: "continuation",
    resumesRunId: "original",
    readSession: () => loadSessionEntry(chat),
    ...options,
  });

it.each(["channel-owner", "operator"] as const)(
  "keeps the %s right across two yields",
  async (source) => {
    await inRun(
      "original",
      () => keep("original"),
      cronContext.createCronCreatorAuthorityCapability("original", { kind: "unknown" }, { source }),
    );
    const resumed = resume()!;
    expect(resumed).toMatchObject({
      callerOrigin: { kind: "unknown" },
      managementEntitlement: { source },
    });
    await inRun("continuation", () => keep("continuation"), resumed);
    expect(resume()).toBeUndefined();
    const second = resume({ runId: "second", resumesRunId: "continuation" });
    expect(second?.managementEntitlement).toEqual({ source });
    expect(second?.isCurrent?.()).toBe(true);
  },
);

it("continues only the turn that paused", async () => {
  await inRun("original", () => keep("original"));
  expect(resume({ resumesRunId: undefined })).toBeUndefined();
  expect(resume({ resumesRunId: "someone-else" })).toBeUndefined();
  expect(resume({ agentId: "other" })).toBeUndefined();
  expect(resume()).toBeDefined();
});

it.each(["none", "self", "manage"] as const)(
  "gives back no more than an operator with automations=%s may do",
  async (automations) => {
    await inRun("original", () => keep("original"));
    const authority = createTestOperatorAuthority({
      profileId: "person",
      scopes: ["operator.write"],
    });
    const resumed = resume({
      operatorAuthority: { ...authority, grant: { ...authority.grant, automations } },
    });
    expect(Boolean(resumed)).toBe(automations === "manage");
  },
);

it.each([
  ["a new user message", () => dropCronRight(chat.sessionKey)],
  ["a reset", () => replaceSessionEntry(chat, { ...session, lifecycleRevision: "reset" })],
  ["an archive", () => replaceSessionEntry(chat, { ...session, archivedAt: 3 })],
  ["a Gateway restart", () => agentRuns.rotateAgentRunRegistryLifecycleGeneration()],
] as const)("%s ends the right, also of a turn that already resumed", async (_label, end) => {
  await inRun("original", () => keep("original"));
  const resumed = resume()!;
  expect(resumed.isCurrent?.()).toBe(true);
  await end();
  expect(resumed.isCurrent?.()).toBe(false);
  expect(resume()).toBeUndefined();
});

it("keeps nothing for a turn whose own right has ended", async () => {
  await inRun(
    "original",
    () => keep("original"),
    ownerRight("original", () => false),
  );
  expect(resume()).toBeUndefined();
});

it.each([false, true])(
  "binds the yield across async contexts and refuses a replaced run: %s",
  async (replaced) => {
    const outside = new AsyncResource("requester-yield-callback");
    try {
      await inRun("original", async () => {
        const caller = getGatewayToolCallerIdentity()!;
        const claimYield = createRequesterYieldCallback({
          requesterSessionKey: chat.sessionKey,
          requesterAgentId: chat.agentId,
          requesterTurnRunId: "original",
        })!;
        const claim = async () => expect(await claimYield()).toBe(true);
        await outside.runInAsyncScope(() =>
          replaced ? inRun("original", claim) : withGatewayToolCallerIdentity(caller, claim),
        );
      });
      expect(Boolean(resume())).toBe(!replaced);
    } finally {
      outside.emitDestroy();
    }
  },
);
