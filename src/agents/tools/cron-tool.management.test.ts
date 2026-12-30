import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../../gateway/cron-creator-authority-grant.js";
import { consumeCronNextCheckProposal } from "../../infra/agent-run-registry.automation.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import * as sessionNotice from "../../sessions/session-notice.js";
import type { AnyAgentTool } from "./common.js";
import { createCronTool } from "./cron-tool.js";
import { withCronManagementCaller } from "./cron-tool.management.test-support.js";
import type { CronToolOptions } from "./cron-tool.types.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import * as gatewayModule from "./gateway.js";

const jobId = "existing-job";
const configRevision = "sha256:stored-job";
const getCall = ["cron.get", { id: jobId }];
function updateCalls(patch: Record<string, unknown>, readsCurrent = false) {
  return [
    ...(readsCurrent ? [getCall] : []),
    [
      "cron.update",
      { id: jobId, patch, ...(readsCurrent ? { expectedConfigRevision: configRevision } : {}) },
    ],
  ];
}

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

async function withAdminTool(
  origin: "unknown" | "channel-owner",
  payload: Record<string, unknown> | undefined,
  run: (tool: ReturnType<typeof createCronTool>, calls: Array<[string, unknown]>) => Promise<void>,
  storedJob?: Record<string, unknown>,
  creatorOptions: Pick<
    CronToolOptions,
    | "config"
    | "creatorToolAllowlist"
    | "creatorToolAllowlistCaptureRef"
    | "currentDeliveryContext"
    | "currentChatType"
    | "repairsAutomation"
  > = {},
) {
  const runId = "admin-management-tool-run";
  return withCronManagementCaller(
    runId,
    async (identity) => {
      const calls: Array<[method: string, params: unknown]> = [];
      const resolveCreatorToolAuthority = vi.fn(async () => {
        throw new Error("Admin management must not recapture the creator's tool authority");
      });
      async function callGatewayTool<T>(method: string, _options: unknown, params: unknown) {
        const caller = getGatewayToolCallerIdentity();
        expect(caller?.cronCreatorAuthorityGrant).toBeUndefined();
        expect(caller?.cronManagementGrant).toBeDefined();
        return withCronManagementGrant(caller!.cronManagementGrant!, identity, method, async () => {
          getCronManagementAuthority(identity)!();
          calls.push([method, params]);
          return (
            method === "cron.get"
              ? { id: jobId, configRevision, payload, ...storedJob }
              : { id: jobId, removed: method === "cron.remove" }
          ) as T;
        });
      }
      const options = {
        ...creatorOptions,
        runId,
        agentSessionKey: identity.sessionKey,
        resolveCreatorToolAuthority,
      };
      using _ = vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(callGatewayTool);
      await run(createCronTool(options), calls);
      expect(resolveCreatorToolAuthority).not.toHaveBeenCalled();
    },
    origin,
  );
}

it("does not reassign an automation to main for an unrepresentable agent ID", async () => {
  await withAdminTool("unknown", undefined, async (tool, calls) => {
    await expect(
      tool.execute("update", { action: "update", jobId, job: { agentId: "客服" } }),
    ).rejects.toThrow("agentId");
    expect(calls).toEqual([]);
  });
});

const command = { kind: "command", argv: ["printf", "proof"] };
it.each([
  { origin: "channel-owner", input: { ...command, timeoutSeconds: 30 }, stored: undefined },
  { origin: "unknown", input: { timeoutSeconds: null }, stored: command },
] as const)("edits commands ($origin)", async ({ origin, input, stored }) => {
  await withAdminTool(origin, stored, async (tool, calls) => {
    await expect(
      tool.execute("update", { action: "update", jobId, job: { payload: input } }),
    ).resolves.toMatchObject({ details: { id: jobId } });
    const patch = { payload: stored ? { kind: "command", timeoutSeconds: null } : input };
    expect(calls).toEqual(updateCalls(patch, Boolean(stored)));
  });
});

const managementOnlyRefusal = (action: string) =>
  `OpenClaw did not run the automation ${action} action. This turn can only list, get, update, run, remove, or bind automations. Use the Automations page for other actions.`;
const COMMAND_EDIT_REFUSAL =
  "OpenClaw did not change this automation. Changing command or on-exit automations needs a Control UI administrator or the configured channel owner. Ask one of them in chat, or use the Automations page.";

async function withUngrantedTool(
  storedPayload: Record<string, unknown> | undefined,
  run: (tool: AnyAgentTool, calls: Array<[string, unknown]>) => Promise<void>,
) {
  const calls: Array<[method: string, params: unknown]> = [];
  using _ = vi
    .spyOn(gatewayModule, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, params: unknown) => {
      expect(getGatewayToolCallerIdentity()?.cronManagementGrant).toBeUndefined();
      calls.push([method, params]);
      return (
        method === "cron.get"
          ? { id: jobId, configRevision, payload: storedPayload }
          : { id: jobId }
      ) as T;
    });
  await run(createCronTool({ agentSessionKey: "agent:main:main" }), calls);
}

describe("refuses full-definition calls the turn's authority does not cover", () => {
  const onExit = { kind: "on-exit", command: "make", cwd: "/repo" };
  it.each([
    [
      "add a command payload",
      {
        action: "add",
        job: { name: "cmd", schedule: { kind: "every", everyMs: 60_000 }, payload: command },
      },
      "automation command payloads cannot be created or edited through the agent automations tool; use the CLI or Gateway API.",
    ],
    [
      "add an on-exit schedule",
      {
        action: "add",
        job: {
          name: "exit",
          schedule: onExit,
          payload: { kind: "agentTurn", message: "report" },
        },
      },
      "automation on-exit schedules cannot be created or edited through the agent automations tool; use the CLI or Gateway API.",
    ],
    [
      "update to a command payload",
      { action: "update", jobId, job: { payload: command } },
      COMMAND_EDIT_REFUSAL,
    ],
    [
      "update to an on-exit schedule",
      { action: "update", jobId, job: { schedule: onExit } },
      COMMAND_EDIT_REFUSAL,
    ],
  ])("without a grant: %s", async (_label, args, message) => {
    await withUngrantedTool(undefined, async (tool, calls) => {
      await expect(tool.execute("ungranted", args)).rejects.toMatchObject({ message });
      expect(calls).toEqual([]);
    });
  });

  it("without a grant: edit a stored command job without naming its kind", async () => {
    await withUngrantedTool(command, async (tool, calls) => {
      await expect(
        tool.execute("ungranted", {
          action: "update",
          jobId,
          job: { payload: { timeoutSeconds: 30 } },
        }),
      ).rejects.toMatchObject({ message: COMMAND_EDIT_REFUSAL });
      expect(calls).toEqual([getCall]);
    });
  });

  it.each([
    ["plan", { names: ["Brief"], slots: [{ slotId: "brief", name: "Brief" }] }],
    [
      "add",
      {
        job: {
          name: "Brief",
          declarationKey: "brief",
          owner: { agentId: "main", sessionKey: "agent:main:main" },
          schedule: { kind: "every", everyMs: 60_000 },
          payload: { kind: "systemEvent", text: "brief" },
        },
        contextMessages: 2,
        position: 1,
        planId: "plan",
        slotId: "brief",
      },
    ],
    ["wake", { text: "wake up", mode: "now", sessionKey: "agent:main:main" }],
    ["status", {}],
    ["runs", { jobId, runId: "run-1" }],
    ["scratch_get", { jobId, maxChars: 100 }],
    ["scratch_set", { jobId, content: "notes", expectedRevision: 0 }],
    ["record_result", { jobId, outcome: "success" }],
    ["next_check", { in: "15m" }],
  ])("on a management-only turn: %s", async (action, fields) => {
    await withAdminTool("unknown", undefined, async (tool, calls) => {
      await expect(tool.execute(action, { action, ...fields })).rejects.toMatchObject({
        message: managementOnlyRefusal(action),
      });
      expect(calls).toEqual([]);
    });
  });
});

it("permits explicit on-exit edits through admitted management", async () => {
  await withAdminTool("unknown", undefined, async (tool, calls) => {
    const patch = { schedule: { kind: "on-exit", command: "make", cwd: "/repo" } };
    await tool.execute("on-exit-update", { action: "update", jobId, job: patch });
    expect(calls).toEqual(updateCalls(patch));
  });
});

const completeCapture = { value: { version: 1, source: "final-executable-surface" } } as const;
const execTools: NonNullable<CronToolOptions["creatorToolAllowlist"]> = [
  { name: "exec", execOrigin: "openclaw" },
];
it.each<
  [
    string,
    CronToolOptions["creatorToolAllowlist"],
    CronToolOptions["creatorToolAllowlistCaptureRef"],
    string | undefined,
  ]
>([
  ["complete exec authority", execTools, completeCapture, undefined],
  ["no exec authority", ["read"], completeCapture, "Gateway exec authority"],
  [
    "incomplete executable surface",
    execTools,
    {},
    "did not capture the complete model-callable tool surface",
  ],
])("checks the manager's own stream exec authority: %s", async (_label, tools, capture, error) => {
  const config = { tools: { exec: { host: "gateway", mode: "full" } } } as const;
  setRuntimeConfigSnapshot(config);
  await withAdminTool(
    "unknown",
    undefined,
    async (tool, calls) => {
      const activation = tool.execute("stream-enable", {
        action: "update",
        jobId,
        job: { enabled: true },
      });
      if (error) {
        await expect(activation).rejects.toThrow(error);
        expect(calls).toEqual([getCall]);
      } else {
        await expect(activation).resolves.toMatchObject({ details: { id: jobId } });
        expect(calls).toEqual(updateCalls({ enabled: true }, true));
      }
    },
    {
      enabled: false,
      schedule: { kind: "stream", command: ["node", "events.mjs"] },
      state: {},
    },
    { config, creatorToolAllowlist: tools, creatorToolAllowlistCaptureRef: capture },
  );
});

it.each([true, false])("confirms a change unless it is a repair (repair=%s)", async (repair) => {
  using _ = vi.spyOn(sessionNotice, "captureSessionGeneration").mockResolvedValue({
    agentId: "main",
    storePath: "/store",
    sessionKey: "s",
    sessionId: "id",
    lifecycleRevision: null,
  });
  using post = vi
    .spyOn(sessionNotice, "postSessionNotice")
    .mockResolvedValue({ status: "posted", delivered: false });
  await withAdminTool(
    "channel-owner",
    undefined,
    async (tool) => {
      await tool.execute("update", { action: "update", jobId, job: { name: "Prices" } });
    },
    { name: "Competitor prices" },
    { repairsAutomation: repair },
  );
  expect(post).toHaveBeenCalledTimes(repair ? 0 : 1);
});

it("tells the chat when it turns an automation off or deletes it", async () => {
  const generation = {
    agentId: "main",
    storePath: "/store",
    sessionKey: "s",
    sessionId: "id",
    lifecycleRevision: null,
  };
  using _ = vi.spyOn(sessionNotice, "captureSessionGeneration").mockResolvedValue(generation);
  using post = vi
    .spyOn(sessionNotice, "postSessionNotice")
    .mockResolvedValue({ status: "posted", delivered: false });
  await withAdminTool(
    "channel-owner",
    undefined,
    async (tool) => {
      await tool.execute("update", { action: "update", jobId, job: { enabled: false } });
      await tool.execute("remove", { action: "remove", jobId });
    },
    { name: "Competitor prices" },
  );
  expect(post.mock.calls.map(([call]) => call.notice.text)).toEqual([
    'Automation "existing-job" is paused.\nTo start it again, ask here or turn it back on in Automations.',
    'Automation "Competitor prices" was deleted.',
  ]);
});

it.each([
  ["direct", { channel: "telegram", to: "42" }],
  ["group", undefined],
] as const)("sends the chat notice out only from a private chat (%s)", async (chatType, onlyTo) => {
  using _ = vi.spyOn(sessionNotice, "captureSessionGeneration").mockResolvedValue({
    agentId: "main",
    storePath: "/store",
    sessionKey: "s",
    sessionId: "id",
    lifecycleRevision: null,
  });
  using post = vi
    .spyOn(sessionNotice, "postSessionNotice")
    .mockResolvedValue({ status: "posted", delivered: false });
  await withAdminTool(
    "channel-owner",
    undefined,
    async (tool) => {
      await tool.execute("update", { action: "update", jobId, job: { enabled: false } });
    },
    undefined,
    { currentChatType: chatType, currentDeliveryContext: { channel: "telegram", to: "42" } },
  );
  expect(post.mock.calls[0]?.[0].onlyTo).toEqual(onlyTo);
});

it("keeps the chat notice in the chat when the chat app send fails", async () => {
  using _ = vi.spyOn(sessionNotice, "captureSessionGeneration").mockResolvedValue({
    agentId: "main",
    storePath: "/store",
    sessionKey: "s",
    sessionId: "id",
    lifecycleRevision: null,
  });
  using post = vi
    .spyOn(sessionNotice, "postSessionNotice")
    .mockResolvedValueOnce({ status: "failed", stage: "delivery", error: "offline" })
    .mockResolvedValue({ status: "posted", delivered: false });
  await withAdminTool(
    "channel-owner",
    undefined,
    async (tool) => {
      await tool.execute("update", { action: "update", jobId, job: { enabled: false } });
    },
    undefined,
    { currentChatType: "direct", currentDeliveryContext: { channel: "telegram", to: "42" } },
  );
  expect(post.mock.calls.map(([call]) => call.onlyTo)).toEqual([
    { channel: "telegram", to: "42" },
    undefined,
  ]);
});

it("limits management authority to its admitted actions", async () => {
  await withAdminTool(
    "unknown",
    undefined,
    async (tool, calls) => {
      for (const includeDisabled of [false, true]) {
        const result = await tool.execute("manager-inventory", {
          action: "list",
          includeDisabled,
        });
        expect(result.details).toMatchObject({
          scope: "gateway",
          includeDisabled,
          inventoryHint: expect.stringContaining("Absence does not prove deletion"),
        });
      }
      expect((await tool.execute("manager-get", { action: "get", jobId })).details).toMatchObject({
        id: jobId,
      });
      expect(calls).toEqual([
        ["cron.list", { includeDisabled: false, compact: true }],
        ["cron.list", { includeDisabled: true, compact: true }],
        ["cron.get", { id: jobId }],
      ]);
    },
    undefined,
  );
});

describe("cron next_check action", () => {
  const RUN_ID = "paced-run";
  const JOB_ID = "paced-job";
  let runClaimId: string | undefined;

  afterEach(() => {
    runRegistry.releaseAgentRunContext(RUN_ID, runClaimId);
    runRegistry.clearAgentRunContext(RUN_ID);
    runClaimId = undefined;
  });

  function nextCheck(scopedJobId: string | null = JOB_ID, delay = "15m") {
    const opts = scopedJobId ? { selfRemoveOnlyJobId: scopedJobId, runId: RUN_ID } : undefined;
    const tool = createCronTool(opts);
    return tool.execute("call-next-check", { action: "next_check", in: delay });
  }

  function registerRun(nextCheckEnabled: boolean) {
    runClaimId = runRegistry.claimAgentRunContext(
      RUN_ID,
      {
        sessionKey: `agent:main:cron:${JOB_ID}`,
        cronRunsByJobId: new Map([[JOB_ID, { nextCheckEnabled, assertCurrent: () => {} }]]),
      },
      { trackOwner: true, ownsContext: true },
    );
  }

  it("rejects a proposal when the current job does not admit next_check", async () => {
    registerRun(false);

    await expect(nextCheck()).rejects.toThrow(
      "cron next_check requires pacing or a one-shot session continuation",
    );
  });

  it("rejects next_check outside a current cron run", async () => {
    await expect(nextCheck(null)).rejects.toThrow(
      "cron next_check is only available to the currently running job",
    );
  });

  it("keeps proposals isolated when a shared run context adds another job", async () => {
    registerRun(true);
    await nextCheck();

    runRegistry.claimAgentRunContext(RUN_ID, {
      cronRunsByJobId: new Map([["next-job", { nextCheckEnabled: true, assertCurrent: () => {} }]]),
    });
    await nextCheck("next-job", "30m");

    expect(consumeCronNextCheckProposal(RUN_ID, JOB_ID)).toBe(15 * 60_000);
    expect(consumeCronNextCheckProposal(RUN_ID, "next-job")).toBe(30 * 60_000);
  });
});
