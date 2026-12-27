import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { typeCheckSources } from "../../../test/helpers/typescript.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import { CronService } from "../../cron/service.js";
import { createCronStoreHarness, createNoopLogger } from "../../cron/service.test-harness.js";
import type { CronJob } from "../../cron/types.js";
import { GatewayClientRequestError } from "../../gateway/client.js";
import { projectCronListJobs } from "../../gateway/server-methods/cron-list-projection.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { applyCodeModeCatalog } from "../code-mode.js";
import {
  createCodeModeHarness,
  resetCodeModeTestState,
  runUntilCompleted,
} from "../code-mode.test-support.js";
import { createToolSearchTools, TOOL_CALL_RAW_TOOL_NAME } from "../tool-search.js";
import { createCronTool } from "./cron-tool.js";
import * as gatewayModule from "./gateway.js";
import { jsonResult } from "./tool-results.js";

const job: CronJob = {
  id: "invoice-check",
  name: "Check unpaid invoices",
  enabled: true,
  createdAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "main",
  wakeMode: "next-heartbeat",
  payload: { kind: "systemEvent", text: "Check unpaid invoices" },
  state: { scheduleErrorCount: 3, lastError: "schedule error: bad cron expr" },
};
const compactSourceJob: CronJob = {
  ...job,
  agentId: "main",
  enabled: false,
  state: {
    runningAtMs: 0,
    autoDisabled: { reason: "consecutive-failures", atMs: 0, consecutiveErrors: 3 },
  },
};
const page = { total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null };
const deliveryPreview = { label: "Current conversation", detail: "No external delivery" };
const createJob = {
  name: job.name,
  schedule: job.schedule,
  sessionTarget: job.sessionTarget,
  wakeMode: job.wakeMode,
  payload: job.payload,
};
const history = {
  ...page,
  entries: [
    {
      ts: 1_800_000_000_000,
      jobId: job.id,
      action: "finished",
      status: "ok",
      summary: "Three unpaid invoices",
    },
  ],
};

function createCronService(storePath: string) {
  return new CronService({
    scheduler: createTestGatewayScheduler(),
    nowMs: () => Date.now(),
    storePath,
    cronEnabled: true,
    defaultAgentId: "main",
    sessionStorePath: path.join(path.dirname(storePath), "sessions.json"),
    log: createNoopLogger(),
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
}

function mockGateway(call: typeof gatewayModule.callGatewayTool) {
  const spy = vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(call);
  onTestFinished(() => spy.mockRestore());
}

function codeMode(tool: ReturnType<typeof createCronTool>) {
  onTestFinished(resetCodeModeTestState);
  const h = createCodeModeHarness();
  applyCodeModeCatalog({ ...h.ctx, tools: [...h.tools, tool] });
  return {
    toolCall: expectDefined(
      createToolSearchTools(h.ctx).find((entry) => entry.name === TOOL_CALL_RAW_TOOL_NAME),
      "Tool Search call",
    ),
    run: (code: string) =>
      runUntilCompleted({
        execTool: expectDefined(h.tools[0], "Code Mode exec"),
        waitTool: expectDefined(h.tools[1], "Code Mode wait"),
        code,
      }),
  };
}

function expectOutput(tool: ReturnType<typeof createCronTool>, details: unknown) {
  expect(
    Value.Errors(expectDefined(tool.outputSchema, "automations output schema"), details),
  ).toEqual([]);
}

describe("automations output contract", () => {
  const { makeStorePath } = createCronStoreHarness({ prefix: "cron-code-mode-output-" });

  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
  });

  it("composes a trusted plan and add receipt using real Code Mode bindings", async () => {
    const saved = cronJobReadView(job);
    const gatewayCall = vi.fn().mockResolvedValue(saved);
    mockGateway(gatewayCall);
    const tool = createCronTool({ requireCreationPlan: true });
    const { createSubscribedCodeModeHarness } =
      await import("../code-mode.bridge.lifecycle.test-support.js");
    const { onAgentEventForRun } = await import("../../infra/agent-events.js");
    const harness = createSubscribedCodeModeHarness({ name: "automation-create" });
    onTestFinished(() => harness.dispose());
    onTestFinished(resetCodeModeTestState);
    const lifecycle: Array<Record<string, unknown>> = [];
    onTestFinished(
      onAgentEventForRun(harness.runId, (e) => {
        if (e.stream === "tool" && e.data.name === tool.name) {
          lifecycle.push(e.data);
        }
      }),
    );
    applyCodeModeCatalog({ ...harness, tools: [...harness.tools, tool] });
    const run = (code: string) =>
      runUntilCompleted({ execTool: harness.tools[0]!, waitTool: harness.tools[1]!, code });
    const composed =
      await run(`const plan = await automations({action:"plan",names:["Invoice check"]});
      const result = await automations({action:"add",job:${JSON.stringify(createJob)}});
      return {plan, receipt:result.automationCreation};`);
    expect(composed).toMatchObject({
      status: "completed",
      value: {
        plan: { type: "automation_creation_plan", planId: expect.any(String) },
        receipt: {
          type: "automation_creation_result",
          slotId: "1",
          jobId: job.id,
          status: "created",
        },
      },
    });
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    const nested = await harness.readNestedActivities();
    expect(nested.map((m) => m.details)).toMatchObject([
      {
        toolName: tool.name,
        input: { action: "plan" },
        isError: false,
        result: { details: { type: "automation_creation_plan" } },
      },
      {
        toolName: tool.name,
        input: { action: "add", job: { name: job.name } },
        isError: false,
        result: { details: { automationCreation: { jobId: job.id, status: "created" } } },
      },
    ]);
    expect(lifecycle.filter((e) => e.phase === "result")).toMatchObject([
      { isError: false, result: { details: { type: "automation_creation_plan" } } },
      {
        isError: false,
        result: { details: { automationCreation: { jobId: job.id, status: "created" } } },
      },
    ]);
  });

  it("keeps older full inventories valid after compact fallback", async () => {
    const gatewayCall = vi
      .fn()
      .mockRejectedValueOnce(
        new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: "invalid cron.list params: unexpected property 'compact'",
        }),
      )
      .mockResolvedValueOnce({
        ...page,
        snapshotRevision: "old-inventory",
        jobs: [{ ...job, effectiveAgentId: "main" }],
        deliveryPreviews: { [job.id]: deliveryPreview },
      });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    const result = await tool.execute("call-full", { action: "list" });
    expect(gatewayCall).toHaveBeenCalledTimes(2);
    expect(result.details).toMatchObject({
      includeDisabled: false,
      inventoryHint: expect.stringContaining("Disabled automations are omitted"),
    });
    expectOutput(tool, result.details);
  });

  it("accepts the ended and reauthorization flags that Gateway projections emit", async () => {
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    onTestFinished(() => cron.stop());
    const ownerSessionKey = "agent:main:telegram:direct:creator";
    const blocked: CronJob = {
      ...job,
      enabled: false,
      schedule: { kind: "at", at: new Date(1000).toISOString() },
      state: {
        oneShotEnded: true,
        review: {
          reviewedAtMs: 1000,
          configRevision: "reviewed",
          offer: { kind: "prompt", message: "Check once.", reason: "Fewer reads." },
        },
      },
      id: "dm-capped-watcher",
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Check the queue", toolsAllow: ["read"] },
      owner: { sessionKey: ownerSessionKey, accountId: "work" },
      scheduledToolPolicy: { version: 1, mode: "account", ownerSessionKey, ownerAccountId: "work" },
    };
    const source = {
      ...page,
      jobs: [freezeJsonSnapshot(structuredClone(blocked))],
      snapshotRevision: "blocked-inventory",
    };
    const compactList = { ...source, jobs: projectCronListJobs(cron, source, true) };
    const details = cronJobReadView(blocked);
    expect(compactList.jobs[0]).toMatchObject({
      oneShotEnded: true,
      reauthorizationRequired: true,
      review: blocked.state.review,
    });
    expect(details).toMatchObject({ reauthorizationRequired: true });
    const gatewayCall = vi
      .fn()
      .mockResolvedValueOnce(await cron.status())
      .mockResolvedValueOnce(details)
      .mockResolvedValueOnce(compactList)
      .mockResolvedValueOnce({ ...source, jobs: projectCronListJobs(cron, source, false) });
    const gatewaySpy = vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(gatewayCall);
    onTestFinished(() => gatewaySpy.mockRestore());
    const tool = createCronTool();
    const outputSchema = expectDefined(tool.outputSchema, "automations output schema");
    for (const args of [
      { action: "status" },
      { action: "get", jobId: blocked.id },
      { action: "list" },
      { action: "list" },
    ]) {
      const result = await tool.execute(`reauthorization-${args.action}`, args);
      expect(Value.Errors(outputSchema, result.details), args.action).toEqual([]);
    }
    expect(gatewayCall).toHaveBeenCalledTimes(4);
  });

  it("keeps due as the default and explains how to run a future job manually", async () => {
    const gatewayCall = vi.fn().mockResolvedValue({ ok: true, ran: false, reason: "not-due" });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    const result = await tool.execute("not-due", { action: "run", jobId: "job" });
    expect(gatewayCall.mock.calls[0]?.[2]).toEqual({
      id: "job",
      mode: "due",
      waitTimeoutMs: 60_000,
    });
    expect(result.details).toMatchObject({
      ran: false,
      reason: "not-due",
      note: expect.stringContaining('runMode: "force"'),
    });
    expectOutput(tool, result.details);
  });

  it("still runs on a shipped Gateway that rejects the run wait", async () => {
    const gatewayCall = vi
      .fn()
      .mockRejectedValueOnce(
        new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: "invalid cron.run params: unexpected property 'waitTimeoutMs'",
        }),
      )
      .mockResolvedValueOnce({ ok: true, enqueued: true, runId: "manual:job:1" });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    const result = await tool.execute("call-run", {
      action: "run",
      jobId: "job",
      runMode: "force",
    });
    expect(gatewayCall.mock.calls.map((call) => call[2])).toEqual([
      { id: "job", mode: "force", waitTimeoutMs: 60_000 },
      { id: "job", mode: "force" },
    ]);
    expect(result.details).toMatchObject({ runId: "manual:job:1", note: expect.any(String) });
    expectOutput(tool, result.details);
  });

  it.each([
    {
      label: "omitted timeoutMs",
      args: { action: "run", jobId: "job", runMode: "force" },
      expectedWaitMs: 60_000,
    },
    {
      label: "minimum positive integer",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 1 },
      expectedWaitMs: 1,
    },
    {
      label: "explicit 10s wait",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 10_000 },
      expectedWaitMs: 10_000,
    },
    {
      label: "below max wait cap",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 599_999 },
      expectedWaitMs: 599_999,
    },
    {
      label: "at max wait cap",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 600_000 },
      expectedWaitMs: 600_000,
    },
    {
      label: "just above max wait cap",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 600_001 },
      expectedWaitMs: 600_000,
    },
    {
      label: "far above max wait cap",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: 3_600_000 },
      expectedWaitMs: 600_000,
    },
    {
      label: "MAX_SAFE_INTEGER clamped",
      args: {
        action: "run",
        jobId: "job",
        runMode: "force",
        timeoutMs: Number.MAX_SAFE_INTEGER,
      },
      expectedWaitMs: 600_000,
    },
    {
      label: "null timeoutMs",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: null },
      expectedWaitMs: 60_000,
    },
    {
      label: "empty string timeoutMs",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: "" },
      expectedWaitMs: 60_000,
    },
    {
      label: "blank string timeoutMs",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: "   " },
      expectedWaitMs: 60_000,
    },
    {
      label: "numeric string timeoutMs",
      args: { action: "run", jobId: "job", runMode: "force", timeoutMs: "10000" },
      expectedWaitMs: 10_000,
    },
    {
      label: "snake_case timeout_ms alias",
      args: { action: "run", jobId: "job", runMode: "force", timeout_ms: 10_000 },
      expectedWaitMs: 10_000,
    },
    {
      label: "trimmed run action",
      args: { action: " run ", jobId: "job", runMode: "force", timeoutMs: 10_000 },
      expectedWaitMs: 10_000,
    },
    {
      label: "null-prototype object",
      args: Object.assign(Object.create(null), {
        action: "run",
        jobId: "job",
        runMode: "force",
        timeoutMs: 10_000,
      }),
      expectedWaitMs: 10_000,
    },
  ])(
    "aligns run execution timeout budget with cron.run Gateway timeout ($label)",
    async ({ args, expectedWaitMs }) => {
      const expectedGatewayTimeoutMs = expectedWaitMs + 60_000;
      const gatewayCall = vi.fn().mockResolvedValue({
        ok: true,
        enqueued: true,
        runId: "manual:job:1",
      });
      mockGateway(gatewayCall);
      const tool = createCronTool();

      await tool.execute("call-run-timeout-budget", args);

      expect(gatewayCall).toHaveBeenCalledOnce();
      const [method, gatewayOpts, params] = gatewayCall.mock.calls[0] ?? [];
      expect(method).toBe("cron.run");
      expect(params).toMatchObject({ id: "job", mode: "force", waitTimeoutMs: expectedWaitMs });
      expect(gatewayOpts).toMatchObject({ timeoutMs: expectedGatewayTimeoutMs });
      expect(tool.getExecutionTimeoutMs?.(args)).toBe(expectedGatewayTimeoutMs);
      expect(tool.getExecutionTimeoutMs?.(args)).toBe(gatewayOpts?.timeoutMs);
    },
  );

  it("returns undefined without throwing for non-run, malformed, or hostile timeout budget inputs", async () => {
    const gatewayCall = vi.fn().mockResolvedValue({ ok: true });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    expect(tool.getExecutionTimeoutMs).toBeTypeOf("function");

    const throwingAction = Object.defineProperty({}, "action", {
      enumerable: true,
      get() {
        throw new Error("action getter threw");
      },
    });
    const throwingTimeout = Object.defineProperty({ action: "run" }, "timeoutMs", {
      enumerable: true,
      get() {
        throw new Error("timeoutMs getter threw");
      },
    });
    const inheritedRun = Object.create({ action: "run", timeoutMs: 10_000 });
    const { proxy: revokedProxy, revoke } = Proxy.revocable(
      { action: "run", timeoutMs: 10_000 },
      {},
    );
    revoke();

    const ignoredInputs: unknown[] = [
      undefined,
      null,
      "run",
      42,
      true,
      ["run"],
      inheritedRun,
      revokedProxy,
      throwingAction,
      throwingTimeout,
      {},
      { timeoutMs: 10_000 },
      { action: "" },
      { action: "   " },
      { action: 123, timeoutMs: 10_000 },
      { action: "RUN", timeoutMs: 10_000 },
      { action: "list", timeoutMs: 10_000 },
      { action: "status", timeoutMs: 10_000 },
      { action: "get", jobId: "job", timeoutMs: 10_000 },
      { action: "add", timeoutMs: 10_000 },
      { action: "update", jobId: "job", timeoutMs: 10_000 },
      { action: "remove", jobId: "job", timeoutMs: 10_000 },
      { action: "runs", jobId: "job", timeoutMs: 10_000 },
      { action: "wake", text: "hi", timeoutMs: 10_000 },
      { action: "bind", jobId: "job", timeoutMs: 10_000 },
      { action: "plan", names: ["a"], timeoutMs: 10_000 },
    ];

    for (const input of ignoredInputs) {
      expect(() => tool.getExecutionTimeoutMs?.(input)).not.toThrow();
      expect(tool.getExecutionTimeoutMs?.(input)).toBeUndefined();
    }

    const invalidTimeouts: unknown[] = [
      0,
      -1,
      10.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "abc",
      "0",
      "-5",
      true,
      {},
      [],
    ];

    for (const timeoutMs of invalidTimeouts) {
      const args = { action: "run", jobId: "job", timeoutMs };
      expect(() => tool.getExecutionTimeoutMs?.(args)).not.toThrow();
      expect(tool.getExecutionTimeoutMs?.(args)).toBeUndefined();
    }

    const rejectedTimeouts: unknown[] = [0, -1, 10.5, Number.NaN, "abc"];
    for (const timeoutMs of rejectedTimeouts) {
      await expect(
        tool.execute("invalid-timeout", { action: "run", jobId: "job", timeoutMs }),
      ).rejects.toThrow(/timeoutMs must be a positive integer/);
    }
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("preserves terminal approval outcomes through direct tools, Tool Search, and Code Mode", async () => {
    let refusal: Record<string, unknown>;
    const gatewayCall = vi.fn().mockImplementation(async () => {
      throw new GatewayClientRequestError({
        code: "FORBIDDEN",
        message: "Approval ended",
        details: refusal,
        retryable: false,
      });
    });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    const { toolCall, run } = codeMode(tool);
    for (const outcome of ["operator-denied", "expired", "cancelled"] as const) {
      for (const action of ["add", "update"] as const) {
        refusal = {
          code: "CRON_STREAM_APPROVAL_ENDED",
          saved: false,
          action,
          approvalId: "cron-stream:output-contract",
          outcome,
          message: "The proposal was not saved. Wait for a new user instruction.",
        };
        const args =
          action === "add"
            ? { action, job: createJob }
            : { action, jobId: job.id, job: { name: "Changed name" } };
        const direct = await tool.execute("direct-refusal", args);
        expect(direct.details).toEqual(refusal);
        expectOutput(tool, direct.details);
        const searched = await toolCall.execute("searched-refusal", { id: "automations", args });
        expect(searched.details).toMatchObject({ result: { details: refusal } });
        expect(await run(`return await automations(${JSON.stringify(args)});`)).toMatchObject({
          status: "completed",
          value: refusal,
        });
      }
    }
    gatewayCall.mockRejectedValueOnce(
      new GatewayClientRequestError({
        code: "INVALID_REQUEST",
        message: "An operator declined this watcher proposal.",
      }),
    );
    await expect(tool.execute("invalid", { action: "add", job: createJob })).rejects.toThrow();
  });

  it("composes action results through generated declarations and JavaScript", async () => {
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    onTestFinished(() => cron.stop());
    const source = {
      ...page,
      jobs: [freezeJsonSnapshot(structuredClone(compactSourceJob))],
      snapshotRevision: "inventory-revision",
    };
    const list = { ...source, jobs: projectCronListJobs(cron, source, true) };
    const replies: Record<string, unknown> = {
      "cron.list": list,
      "cron.status": { enabled: true, jobs: 1 },
      "cron.get": job,
      "cron.runs": history,
      "cron.remove": {
        ok: true,
        removed: true,
        activeRunCancellationRequested: true,
        sessionCleanup: "pending",
      },
    };
    const gatewayCall = vi.fn().mockImplementation(async (method: string) => {
      if (!(method in replies)) {
        throw new Error(`Unexpected gateway method: ${method}`);
      }
      return replies[method];
    });
    mockGateway(gatewayCall);
    const tool = createCronTool();
    const streamJob = {
      ...job,
      schedule: { kind: "stream", command: ["node", "events.mjs"] },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Summarize the output" },
    };
    const streamInput = {
      name: streamJob.name,
      schedule: streamJob.schedule,
      sessionTarget: streamJob.sessionTarget,
      payload: streamJob.payload,
    };
    const receipt = {
      approvalId: "cron-stream:output-contract",
      decision: "allow-once",
      source: "operator",
      message:
        "A human operator approved this watcher and its automatic restarts. The approver's identity is not supplied.",
    } as const;
    const approvedResults = {
      direct: { ...streamJob, streamExecutionApproval: receipt },
      declarative: { created: true, job: streamJob, streamExecutionApproval: receipt },
      update: { ...streamJob, streamExecutionApproval: receipt },
    };
    const execute = tool.execute;
    tool.execute = async (...args) => {
      const input = args[1];
      if (isRecord(input) && input.action === "add") {
        return jsonResult(
          isRecord(input.job) && input.job.declarationKey
            ? approvedResults.declarative
            : approvedResults.direct,
        );
      }
      if (isRecord(input) && input.action === "update") {
        return jsonResult(approvedResults.update);
      }
      return await execute(...args);
    };
    const { run } = codeMode(tool);
    const result = await run('return await API.read("tools/automations.d.ts");');
    expect(result).toMatchObject({ status: "completed" });
    const file = result.value as { content: string };
    const composition = `
async function consume() {
  const listed = await automations({ action: "list" });
  const status = await automations({ action: "status" });
  const details = await automations({ action: "get", jobId: "invoice-check" });
  const runs = await automations({ action: "runs", jobId: details.id });
  const direct = await automations({ action: "add", job: ${JSON.stringify(streamInput)} });
  const declarative = await automations({ action: "add", job: ${JSON.stringify({ ...streamInput, declarationKey: "watcher" })} });
  const updated = await automations({ action: "update", jobId: "invoice-check", job: { enabled: true } });
  const removed = await automations({ action: "remove", jobId: "invoice-check" });
  return {
    removed,
    names: listed.jobs.map(job => job.name), next: listed.nextOffset,
    includeDisabled: listed.includeDisabled, inventoryHint: listed.inventoryHint,
    enabled: status.enabled, jobCount: status.jobs, name: details.name,
    scheduleErrorCount: details.state.scheduleErrorCount, summaries: runs.entries.map(entry => entry.summary),
    approvals: [direct, declarative, updated].map(result => "saved" in result ? undefined : result.streamExecutionApproval),
  };
}
`;
    const fileName = "/automations-consumer.ts";
    const declarationSource =
      file.content +
      composition +
      `
async function checkContracts(action: "list" | "runs", input: Parameters<typeof automations>[0]) {
  const listed = await automations({ action: "list" });
  const { includeDisabled, inventoryHint }: { includeDisabled: boolean; inventoryHint: string } = listed;
  await automations({action:"plan",names:["Invoice check", "Follow-up"]});
  await automations({action:"add",position:2,job:${JSON.stringify(createJob)}});
  const scratch = await automations({action:"scratch_get"});
  const checklist: string | undefined = scratch.scratch?.content;
  const planned = await automations({action:"plan",slots:[{slotId:"invoice", name:"Invoice check"}]});
  const bound = await automations({action:"add",planId:planned.planId,slotId:planned.slots[0].slotId,job:${JSON.stringify(createJob)}});
  if (bound.automationCreation?.status === "created") {
    const savedId: string = bound.automationCreation.jobId;
  }
  // @ts-expect-error Invented invoice fields are not part of an automation.
  listed.jobs[0].invoiceTotal;
  const removed = await automations({ action: "remove", jobId: "invoice-check" });
  if (removed.ok) {
    const { activeRunCancellationRequested, sessionCleanup }: {
      activeRunCancellationRequested?: true; sessionCleanup?: "pending";
    } = removed;
  }
  const added = await automations({ action: "add", job: ${JSON.stringify(createJob)} });
  // @ts-expect-error Add can return a direct job or a convergence envelope.
  added.id;
  if ("saved" in added) {
    const saved: false = added.saved;
    const outcome: "operator-denied" | "expired" | "cancelled" = added.outcome;
    return;
  }
  const addedJob = "job" in added ? added.job : added;
  const id: string = addedJob.id;
  const approval = added.streamExecutionApproval;
  if (approval) {
    const receipt: { approvalId: string; decision: "allow-once"; source: "operator"; message: string } = approval;
    // @ts-expect-error A successful stream receipt never represents a denial.
    const denied: "deny" = approval.decision;
  }
  const updated = await automations({ action: "update", jobId: id, job: { enabled: true } });
  const updateApproval: typeof approval = "saved" in updated ? undefined : updated.streamExecutionApproval;
  const warning: string | undefined = "saved" in updated ? undefined : updated.deliveryPreview?.detail;
  const details = await automations({ action: "get", jobId: id });
  // @ts-expect-error Get does not return a write-time delivery preview.
  details.deliveryPreview;
  const run = await automations({ action: "run", jobId: id });
  if (!run.ok) {
    const instance: string | undefined = run.processInstanceId;
  }
  const selected = await automations({ action });
  // @ts-expect-error A dynamic action cannot promise a list result.
  selected.jobs.map(job => job.name);
  const dynamic = await automations(input);
  // @ts-expect-error Broad inputs retain all possible outputs.
  dynamic.entries.map(entry => entry.summary);
}
`;
    expect(typeCheckSources({ [fileName]: declarationSource })).toEqual([]);
    const composed = await run(`${composition}\nreturn await consume();`);
    expect(composed, JSON.stringify(composed)).toMatchObject({
      status: "completed",
      value: {
        removed: replies["cron.remove"],
        names: [job.name],
        includeDisabled: false,
        inventoryHint: expect.stringContaining("get jobId"),
        next: null,
        enabled: true,
        jobCount: 1,
        name: job.name,
        scheduleErrorCount: 3,
        summaries: ["Three unpaid invoices"],
        approvals: [receipt, receipt, receipt],
      },
    });
    expect(gatewayCall).toHaveBeenCalledTimes(5);
  });
});
