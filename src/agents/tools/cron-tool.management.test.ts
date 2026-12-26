import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../../gateway/cron-creator-authority-grant.js";
import { consumeCronNextCheckProposal } from "../../infra/agent-run-registry.automation.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import { formatToolExecutionErrorMessage } from "../tool-execution-error.js";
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
    | "resolveCreatorToolAuthority"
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
              : { id: jobId }
          ) as T;
        });
      }
      const options = {
        runId,
        agentSessionKey: identity.sessionKey,
        resolveCreatorToolAuthority,
        ...creatorOptions,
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

const ownerTools = ["exec", "automations", "web_search", "web_fetch"];
const incompleteMcp =
  "Configured MCP is incomplete for this scheduled run: unrelated: requires interactive approval. Sign in to the affected MCP server and retry, or provide an explicit finite toolsAllow list containing only currently visible tools.";

const discoveryFailure =
  "Configured MCP discovery failed while resolving inherited automation authority: server unavailable";
const unverified = "could not verify the editor's authority";

it.each([
  ["visible tools", ownerTools, ownerTools, incompleteMcp, unverified],
  [
    "missing tool",
    ownerTools,
    ownerTools.slice(0, -1),
    incompleteMcp,
    '"web_fetch" is not visible',
  ],
  ["unknown snapshot", ownerTools, undefined, incompleteMcp, unverified],
  ["wildcard", ["*"], ownerTools, incompleteMcp, incompleteMcp],
  ["requested MCP tool", ["notes__read"], ownerTools, incompleteMcp, incompleteMcp],
  ["discovery failure", ownerTools, ownerTools, discoveryFailure, discoveryFailure],
  ["expired turn", ownerTools, ownerTools, "Creator turn expired", "Creator turn expired"],
] as const)(
  "reports the owner edit blocker: %s",
  async (_label, requested, visible, failure, expected) => {
    const payload = { kind: "agentTurn", message: "Original prompt", toolsAllow: [...requested] };
    await withAdminTool(
      "channel-owner",
      payload,
      async (tool, calls) => {
        const result = tool.execute("update", {
          action: "update",
          jobId,
          toolsAllowMode: "exact",
          job: { payload: { ...payload, message: "Updated prompt" } },
        });
        await expect(result).rejects.toThrow(expected);
        if (expected !== failure) {
          const message = await result.catch((error: unknown) =>
            formatToolExecutionErrorMessage(error, "Unknown error"),
          );
          expect(message).toContain(expected);
          expect(message).not.toMatch(/unrelated|provide an explicit finite|Sign in/);
        }
        expect(calls.map(([method]) => method)).not.toContain("cron.update");
      },
      { owner: { sessionKey: "agent:main:control-ui" } },
      {
        creatorToolAllowlist: visible && [...visible],
        creatorToolAllowlistCaptureRef: {},
        resolveCreatorToolAuthority: async () => {
          throw new Error(failure);
        },
      },
    );
  },
);

const sessionKey = "agent:main:control-ui";
const ownerJob = {
  owner: { sessionKey, accountId: "default" },
  scheduledToolPolicy: {
    version: 1,
    mode: "account",
    ownerSessionKey: sessionKey,
    ownerAccountId: "default",
  },
  reauthorizationRequired: false,
};

it.each([
  ["changed selection", { toolsAllow: ["exec"] }, {}, ownerTools],
  ["model change", {}, {}, ownerTools],
  ["missing tool", {}, {}, ownerTools.slice(0, -1)],
  ["inherited list", { toolsAllowIsDefault: true }, {}, ownerTools],
  ["reauthorization", {}, { reauthorizationRequired: true }, ownerTools],
  ["missing revision", {}, { configRevision: undefined }, ownerTools],
  ["trusted policy", {}, { scheduledToolPolicy: { version: 1, mode: "trusted" } }, ownerTools],
] as const)("still requires authority for owner edits: %s", async (label, saved, job, visible) => {
  await withAdminTool(
    "channel-owner",
    { kind: "agentTurn", message: "Original", toolsAllow: ownerTools, ...saved },
    async (tool, calls) => {
      await expect(
        tool.execute("update", {
          action: "update",
          jobId,
          toolsAllowMode: "exact",
          job: {
            payload: {
              message: "Updated",
              toolsAllow: ownerTools,
              ...(label === "model change" ? { model: "provider/model-b" } : {}),
            },
          },
        }),
      ).rejects.toThrow(/Creator turn expired|missing configRevision/);
      expect(calls.map(([method]) => method)).not.toContain("cron.update");
    },
    { ...ownerJob, ...job },
    {
      creatorToolAllowlist: [...visible],
      creatorToolAllowlistCaptureRef: {},
      resolveCreatorToolAuthority: async () => {
        throw new Error("Creator turn expired");
      },
    },
  );
});

it("pins an exact prompt-only edit to the revision that supplied the tool list", async () => {
  await withAdminTool(
    "channel-owner",
    { kind: "agentTurn", message: "Original", toolsAllow: ownerTools },
    async (tool, calls) => {
      await tool.execute("update", {
        action: "update",
        jobId,
        toolsAllowMode: "exact",
        job: { payload: { message: "Updated", toolsAllow: ownerTools } },
      });
      expect(calls).toEqual(
        updateCalls({ payload: { kind: "agentTurn", message: "Updated" } }, true),
      );
    },
    ownerJob,
    { creatorToolAllowlist: [...ownerTools], creatorToolAllowlistCaptureRef: {} },
  );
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

const MANAGEMENT_ONLY_REFUSAL =
  "This turn can only list, get, update, run, remove, or bind automations. Use the Automations page for other actions.";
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
        message: MANAGEMENT_ONLY_REFUSAL,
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
