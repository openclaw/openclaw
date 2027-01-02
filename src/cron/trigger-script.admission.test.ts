import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  closeAdmittedRunDelegatedAuthority,
  getAdmittedRunDelegatedAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { CodeModeHeadlessResult } from "../agents/code-mode.js";
import { ToolSearchRuntime } from "../agents/tool-search-runtime.js";
import { resolveToolSearchConfig, type ToolSearchToolContext } from "../agents/tool-search.js";
import { jsonResult, type AnyAgentTool } from "../agents/tools/common.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { admitScheduledOccurrence } from "./execution-context-admission.js";
import { cronHostRefusal } from "./host-refusal.js";
import { failedScheduledExecution } from "./scheduled-occurrence.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import { createCronScriptRuntime as createAdmittedCronScriptRuntime } from "./trigger-script.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";
import type { CronStoredJob } from "./types.js";

function completed(value: unknown): CodeModeHeadlessResult {
  return { status: "completed", value, output: [], toolCallCount: 1 };
}

function toolRuntime(ctx: ToolSearchToolContext) {
  return new ToolSearchRuntime(ctx, resolveToolSearchConfig(ctx.runtimeConfig), {
    prepareInput: true,
    validateInput: true,
  });
}

function fixture(
  execute: AnyAgentTool["execute"],
  deps: Partial<Parameters<typeof createCronScriptRuntime>[0]> = {},
  prepareBeforeToolCallParams?: AnyAgentTool["prepareBeforeToolCallParams"],
) {
  const config = {};
  const admitted: AdmittedRunContext[] = [];
  const retained: ToolSearchToolContext[] = [];
  const prepare = vi.fn(async () => ({
    createTools: async (): Promise<AnyAgentTool[]> => [
      {
        name: "probe",
        label: "Probe",
        description: "Observe the invocation owner",
        parameters: { type: "object", properties: {} },
        execute,
        prepareBeforeToolCallParams,
      },
    ],
    context: { config, agentId: "main", sessionKey: "agent:main:cron:probe" },
    scheduledToolPolicy: undefined,
  }));
  const runtime = createCronScriptRuntime({
    config,
    prepareRuntime: prepare,
    runHeadless: async ({ ctx }) => {
      retained.push(ctx);
      return completed({ fire: false, state: await toolRuntime(ctx).callValue("probe", {}) });
    },
    ...deps,
  });
  const input = {
    jobId: "probe",
    script: "return result",
    state: null,
    executionIdentity: {
      ingress: { kind: "schedule", boundary: "cron.isolated-agent", state: "present" } as const,
      onPostAdmission: (context: AdmittedRunContext) => {
        admitted.push(context);
      },
    },
  };
  return { runtime, prepare, admitted, retained, input };
}

it("gives each warm payload invocation fresh authority and releases it after completion", async () => {
  const { runtime, prepare, admitted, retained, input } = fixture(async () => {
    const caller = getGatewayToolCallerIdentity();
    return jsonResult({
      owned: Boolean(caller?.operationalRunInstance && caller.approvalAuthority),
    });
  });
  for (let index = 0; index < 2; index += 1) {
    await expect(runtime.executePayload(input)).resolves.toMatchObject({
      kind: "completed",
      state: { owned: true },
    });
    expect(getAdmittedRunDelegatedAuthority(admitted[index]!)).toBeUndefined();
    await expect(toolRuntime(retained[index]!).callValue("probe", {})).rejects.toThrow();
  }
  expect(prepare).toHaveBeenCalledOnce();
  expect(admitted).toHaveLength(2);
  expect(admitted[1]?.operationalRunInstance).not.toBe(admitted[0]?.operationalRunInstance);
  expect(retained.map((ctx) => ctx.runId)).toEqual(
    admitted.map((context) => context.operationalRunInstance.runId),
  );
});

it("passes the current occurrence assertion to tool construction", async () => {
  const guards: Array<() => void> = [];
  const config = {};
  const runtime = createCronScriptRuntime({
    config,
    prepareRuntime: async () => ({
      createTools: async (_admitted, _signal, _capability, _authority, assertCurrent) => {
        assertCurrent();
        guards.push(assertCurrent);
        return [
          {
            name: "probe",
            label: "Probe",
            description: "Require a current invocation",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              assertCurrent();
              return jsonResult({ current: true });
            },
          },
        ];
      },
      context: { config, agentId: "main", sessionKey: "agent:main:cron:probe" },
      scheduledToolPolicy: undefined,
    }),
    runHeadless: async ({ ctx }) =>
      completed({ state: await toolRuntime(ctx).callValue("probe", {}) }),
  });
  await expect(
    runtime.executePayload({ jobId: "probe", script: "return result", state: null }),
  ).resolves.toMatchObject({ kind: "completed", state: { current: true } });
  expect(guards).toHaveLength(1);
  expect(guards[0]).toThrow();
});

it.each(["admission", "gateway", "abort"] as const)(
  "fences %s revocation during preparation before any source effect",
  async (revocation) => {
    const entered = createDeferred();
    const release = createDeferred();
    const controller = new AbortController();
    let gateway = {} as GatewayRequestContext;
    const execute = vi.fn(async () => jsonResult({ changed: true }));
    const { runtime, admitted, input } = fixture(
      execute,
      { resolveGatewayContext: () => gateway },
      async (args: unknown) => {
        entered.resolve();
        await release.promise;
        return args;
      },
    );
    const result = runtime.executePayload({ ...input, abortSignal: controller.signal });
    try {
      await entered.promise;
      expect(admitted[0]).toBeDefined();
      if (revocation === "admission") {
        closeAdmittedRunDelegatedAuthority(admitted[0]!);
      } else if (revocation === "gateway") {
        gateway = {} as GatewayRequestContext;
      } else {
        controller.abort();
      }
      release.resolve();
      await expect(result).resolves.toMatchObject({ kind: "error" });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await result;
    }
  },
);

it("keeps concurrent invocations independent while sharing prepared tools", async () => {
  const entered = [createDeferred(), createDeferred()];
  const release = [createDeferred(), createDeferred()];
  let calls = 0;
  const { runtime, prepare, admitted, input } = fixture(async () => {
    const index = calls++;
    const before = getGatewayToolCallerIdentity()?.operationalRunInstance;
    entered[index]!.resolve();
    await release[index]!.promise;
    return jsonResult({
      owned:
        before !== undefined && before === getGatewayToolCallerIdentity()?.operationalRunInstance,
    });
  });
  const first = runtime.evaluateTrigger(input);
  const second = runtime.evaluateTrigger(input);
  try {
    await Promise.all(entered.map((entry) => entry.promise));
    release[0]!.resolve();
    await expect(first).resolves.toMatchObject({ kind: "evaluated", state: { owned: true } });
    expect(getAdmittedRunDelegatedAuthority(admitted[1]!)).toBeDefined();
    release[1]!.resolve();
    await expect(second).resolves.toMatchObject({ kind: "evaluated", state: { owned: true } });
    expect(prepare).toHaveBeenCalledOnce();
  } finally {
    release.forEach((entry) => entry.resolve());
    await Promise.all([first, second]);
  }
});

it.each([undefined, "required"] as const)(
  "runs scripts of a child whose parent sandbox is %s only off the host",
  async (sandbox) => {
    const { runtime, prepare, input } = fixture(async () => jsonResult("ran"));
    const occurrence = {
      ...TEST_SCHEDULED_OCCURRENCE,
      childParent: { ...(sandbox ? { sandbox } : {}), assertCurrent() {} },
    };
    for (const run of [runtime.executePayload, runtime.evaluateTrigger]) {
      const result = await run({ ...input, occurrence });
      if (sandbox) {
        expect(result).toMatchObject({
          kind: "error",
          error: expect.stringContaining("restricted environment"),
        });
      } else {
        expect(result.kind).not.toBe("error");
      }
    }
    expect(prepare).toHaveBeenCalledTimes(sandbox ? 0 : 1);
  },
);

it.each([
  "channel-access-ended",
  "requester-access-ended",
  "role-denies",
  "agent-not-in-role",
] as const)("scripts and condition checks wait for access before they start: %s", async (cause) => {
  const execute = vi.fn(async () => jsonResult("ran"));
  const { runtime, input } = fixture(execute);
  const error = operatorRefusalText(cause, "run this automation");
  const occurrence = {
    ...TEST_SCHEDULED_OCCURRENCE,
    mint: async () => failedScheduledExecution(error),
  };
  for (const run of [runtime.executePayload, runtime.evaluateTrigger]) {
    await expect(run({ ...input, occurrence }).catch(cronHostRefusal)).resolves.toEqual({
      status: "error",
      error,
      executionStarted: false,
      errorClassification: { kind: "permanent", recovery: "schedule" },
    });
  }
  expect(execute).not.toHaveBeenCalled();
});

it("applies the current requester's sandbox to old scripts and condition checks", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ workspaceDir }) => {
    const profileId = ensureProfileForEmail("script-owner@example.test").id;
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: workspaceDir } },
      gateway: {
        roles: {
          default: "restricted",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
            restricted: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.write"],
              sandbox: "required",
            },
          },
        },
      },
    };
    setUserProfileRole(profileId, "administrator");
    setRuntimeConfigSnapshot(config);
    const profiles = await prepareUserProfileCatalog();
    const effect = vi.fn(async () => jsonResult({ recorded: true }));
    const script = "await probe({}); return { fire: true };";
    const job: CronStoredJob = {
      ...makeCronJob({
        id: "old-script",
        ownerProfileId: profileId,
        payload: { kind: "script", script, toolsAllow: ["probe"] },
      }),
      createdActor: { type: "human", source: "profile", id: profileId },
    };
    const conditionJob: CronStoredJob = {
      ...job,
      id: "old-condition",
      payload: { kind: "agentTurn", message: "Check the queue", toolsAllow: ["probe"] },
      trigger: { script },
    };
    try {
      for (const mode of ["off", "all"] as const) {
        const runConfig: OpenClawConfig = {
          ...config,
          agents: { defaults: { ...config.agents?.defaults, sandbox: { mode } } },
        };
        setRuntimeConfigSnapshot(runConfig);
        const runtime = createAdmittedCronScriptRuntime({
          config: runConfig,
          prepareRuntime: async ({ jobId }) => ({
            context: {
              config: runConfig,
              agentId: "main",
              sessionKey: `agent:main:cron:${jobId}`,
            },
            scheduledToolPolicy: undefined,
            createTools: async () => [
              {
                name: "probe",
                label: "Probe",
                description: "Record a script effect",
                parameters: { type: "object", properties: {} },
                execute: effect,
              },
            ],
          }),
        });
        for (const role of ["administrator", "restricted"] as const) {
          setUserProfileRole(profileId, role);
          const occurrence = await admitScheduledOccurrence({
            cfg: runConfig,
            job,
            agentId: "main",
            trigger: "cron",
          });
          const conditionOccurrence = await admitScheduledOccurrence({
            cfg: runConfig,
            job: conditionJob,
            agentId: "main",
            trigger: "cron",
          });
          effect.mockClear();
          try {
            const payload = await runtime.executePayload({
              job,
              occurrence,
              deliveryAttemptFence: null,
            });
            const condition = await runtime.evaluateTrigger({
              job: conditionJob,
              occurrence: conditionOccurrence,
              deliveryAttemptFence: null,
              script,
              state: null,
            });
            if (role === "restricted") {
              expect(payload).toMatchObject({
                kind: "error",
                error: expect.stringContaining("restricted environment"),
              });
              expect(condition).toMatchObject({
                kind: "error",
                error: expect.stringContaining("restricted environment"),
              });
              expect(effect).not.toHaveBeenCalled();
            } else {
              expect(payload, JSON.stringify({ mode, role, payload })).toMatchObject({
                kind: "completed",
              });
              expect(condition, JSON.stringify({ mode, role, condition })).toMatchObject({
                kind: "evaluated",
                fire: true,
              });
              expect(effect).toHaveBeenCalledTimes(2);
            }
          } finally {
            conditionOccurrence.release();
            occurrence.release();
          }
        }
      }
    } finally {
      profiles.release();
      clearRuntimeConfigSnapshot();
    }
  });
});
