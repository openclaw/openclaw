import { afterEach, expect, it } from "vitest";
import { retainGatewayResponsePayload } from "../../../packages/gateway-client/src/protocol-request.js";
import { GatewayClientRequestError } from "../../gateway/client.js";
import {
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "../../infra/agent-run-registry.js";
import { readAutomationCreationEvent } from "../../shared/automation-creation.js";
import {
  callGatewayMock,
  createTestCronTool,
  installCronToolTestFixture,
} from "./cron-tool.test-support.js";

installCronToolTestFixture();
afterEach(() => {
  resetAgentRunRegistryForTest();
});
const brief = {
  name: "Morning brief",
  schedule: { kind: "every", everyMs: 60_000 },
  payload: { kind: "systemEvent", text: "Read" },
};

it("recovers a natural add using only the ordered names, never operator-supplied internal IDs", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  const job = structuredClone(brief);
  await expect(tool.execute("natural", { action: "add", job })).rejects.toThrow(
    '"names":["Morning brief"]',
  );
  expect(callGatewayMock).not.toHaveBeenCalled();
  const plan = (await tool.execute("declare", { action: "plan", names: [job.name] })).details;
  expect(plan).toMatchObject({ slots: [{ name: job.name }] });
  await expect(
    tool.execute("invalid", { action: "add", job: { ...job, displayName: " " } }),
  ).rejects.toThrow(/displayName/);
  expect(callGatewayMock).not.toHaveBeenCalled();
  callGatewayMock.mockResolvedValueOnce({ ...job, enabled: false, id: "persisted" });
  const saved = (await tool.execute("retry-original", { action: "add", job })).details;
  expect(saved).toMatchObject({ automationCreation: { status: "created", jobId: "persisted" } });
});

it("binds out-of-order jobs by declared position, not their names or execution order", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  const plan = await tool.execute("plan", { action: "plan", names: ["Same", "Same"] });
  const job = { ...structuredClone(brief), name: "Same" };
  await expect(tool.execute("missing", { action: "add", job })).rejects.toThrow(/position/);
  expect(callGatewayMock).not.toHaveBeenCalled();
  callGatewayMock.mockResolvedValueOnce({ ...job, enabled: true, id: "second" });
  expect((await tool.execute("second", { action: "add", position: 2, job })).details).toMatchObject(
    { automationCreation: { slotId: "2", jobId: "second" } },
  );
  callGatewayMock.mockRejectedValueOnce(new Error("lost response"));
  await expect(tool.execute("first", { action: "add", position: 1, job })).rejects.toThrow(
    /lost response/,
  );
  await expect(
    tool.execute("uncertain-retry", { action: "add", position: 1, job }),
  ).rejects.toThrow(/unused position/);
  expect(callGatewayMock).toHaveBeenCalledTimes(2);
  expect(plan.details).toMatchObject({ slots: [{ slotId: "1" }, { slotId: "2" }] });
});

it("declares all slots without a scheduler call and resolves only newly saved jobs", async ({
  annotate,
}) => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  await expect(
    tool.execute("unplanned", { action: "add", job: { name: "Unplanned" } }),
  ).rejects.toThrow(/action.*plan/);
  expect(callGatewayMock).not.toHaveBeenCalled();
  const slots = [
    { slotId: "brief", name: "Morning brief" },
    { slotId: "weekly", name: "Weekly review" },
  ];
  const plan = readAutomationCreationEvent(
    (await tool.execute("plan-call", { action: "plan", slots })).details,
  );
  expect(plan).toEqual({ type: "automation_creation_plan", planId: expect.any(String), slots });
  if (!plan) {
    throw new Error("missing plan");
  }
  const { planId } = plan;
  expect((await tool.execute("plan-replay", { action: "plan", slots })).details).toEqual(plan);
  await expect(
    tool.execute("second-plan", { action: "plan", slots: slots.slice(0, 1) }),
  ).rejects.toThrow(/already declared/);
  const job = structuredClone(brief);
  await expect(
    tool.execute("typo", { action: "add", planId, slotId: "missing", job }),
  ).rejects.toThrow(/slot/i);
  expect(callGatewayMock).not.toHaveBeenCalled();
  const weeklyJob = { ...job, name: "Weekly review" };
  callGatewayMock
    .mockResolvedValueOnce({ ...job, enabled: true, id: "saved-job" })
    .mockResolvedValueOnce({
      created: false,
      updated: true,
      job: { ...weeklyJob, enabled: true, id: "existing" },
    });
  const firstInput = { action: "add", planId, slotId: "brief", job };
  const secondInput = { action: "add", planId, slotId: "weekly", job: weeklyJob };
  const first = await tool.execute("add-1", firstInput);
  const second = await tool.execute("add-2", secondInput);
  const receipt = { type: "automation_creation_result", planId };
  expect(first.details).toMatchObject({
    automationCreation: { ...receipt, slotId: "brief", status: "created", jobId: "saved-job" },
  });
  expect(second.details).toMatchObject({
    automationCreation: { ...receipt, slotId: "weekly", status: "failed" },
  });
  expect(callGatewayMock.mock.calls.map(([{ params }]) => params)).toEqual([
    expect.not.objectContaining({ planId }),
    expect.not.objectContaining({ planId }),
  ]);
  await annotate(
    JSON.stringify([
      { input: { action: "plan", slots }, details: plan },
      { input: firstInput, details: first.details },
      { input: secondInput, details: second.details },
    ]),
    "scheduler-contract",
  );
});

it("keeps the declared plan and consumed slots when the run rebuilds its tools", async () => {
  const runId = "run-rebuilt-tools";
  registerAgentRunContext(runId, {});
  const job = structuredClone(brief);
  const first = createTestCronTool({ requireCreationPlan: true, runId });
  const plan = (await first.execute("plan", { action: "plan", names: ["Same", "Same"] })).details;
  const named = { ...job, name: "Same" };
  callGatewayMock.mockResolvedValueOnce({ ...named, enabled: true, id: "first" });
  await first.execute("add-1", { action: "add", position: 1, job: named });

  const rebuilt = createTestCronTool({ requireCreationPlan: true, runId });
  callGatewayMock.mockResolvedValueOnce({ ...named, enabled: true, id: "second" });
  expect(
    (await rebuilt.execute("add-2", { action: "add", position: 2, job: named })).details,
  ).toMatchObject({ automationCreation: { slotId: "2", status: "created", jobId: "second" } });
  await expect(
    rebuilt.execute("replay", { action: "add", position: 1, job: named }),
  ).rejects.toThrow(/unused position/);
  expect(
    (await rebuilt.execute("plan-replay", { action: "plan", names: ["Same", "Same"] })).details,
  ).toEqual(plan);
  expect(callGatewayMock).toHaveBeenCalledTimes(2);
});

it("does not share a declared plan between different runs", async () => {
  registerAgentRunContext("run-a", {});
  registerAgentRunContext("run-b", {});
  await createTestCronTool({ requireCreationPlan: true, runId: "run-a" }).execute("plan", {
    action: "plan",
    names: [brief.name],
  });
  await expect(
    createTestCronTool({ requireCreationPlan: true, runId: "run-b" }).execute("add", {
      action: "add",
      job: structuredClone(brief),
    }),
  ).rejects.toThrow(/"action":"plan"/);
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("names the missing slotId for a planId without slotId and keeps the slot usable", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  const job = structuredClone(brief);
  const plan = readAutomationCreationEvent(
    (await tool.execute("plan", { action: "plan", names: [job.name] })).details,
  );
  if (!plan) {
    throw new Error("missing plan");
  }
  await expect(
    tool.execute("mixed", { action: "add", planId: plan.planId, position: 1, job }),
  ).rejects.toThrow(/slotId is required with planId\. Retry with position alone, or with both/);
  await expect(
    tool.execute("slot-only", { action: "add", slotId: "1", position: 1, job }),
  ).rejects.toThrow(/planId is required with slotId\. Retry with position alone, or with both/);
  expect(callGatewayMock).not.toHaveBeenCalled();
  callGatewayMock.mockResolvedValueOnce({ ...job, enabled: true, id: "saved" });
  expect((await tool.execute("fixed", { action: "add", position: 1, job })).details).toMatchObject({
    automationCreation: { slotId: "1", status: "created", jobId: "saved" },
  });
});

it("asks for both IDs when a position alone would not bind a slot", async () => {
  const tool = createTestCronTool();
  const job = structuredClone(brief);
  const plan = readAutomationCreationEvent(
    (await tool.execute("plan", { action: "plan", names: ["First", job.name] })).details,
  );
  if (!plan) {
    throw new Error("missing plan");
  }
  await expect(
    tool.execute("plan-only", { action: "add", planId: plan.planId, position: 2, job }),
  ).rejects.toThrow(/slotId is required with planId\. Retry with both planId and slotId\./);
  await expect(
    tool.execute("slot-only", { action: "add", slotId: "2", position: 2, job }),
  ).rejects.toThrow(/planId is required with slotId\. Retry with both planId and slotId\./);
  expect(callGatewayMock).not.toHaveBeenCalled();
  callGatewayMock.mockResolvedValueOnce({ ...job, enabled: true, id: "saved" });
  expect(
    (await tool.execute("fixed", { action: "add", planId: plan.planId, slotId: "2", job })).details,
  ).toMatchObject({
    automationCreation: { slotId: "2", status: "created", jobId: "saved" },
  });
});

it("releases a planned slot when the conversation already has the declaration", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  await tool.execute("plan", { action: "plan", names: [brief.name] });
  const message =
    "This automation is already set up in this conversation, so nothing was changed. To change it, ask its owner or an administrator.";
  const refusal = new GatewayClientRequestError({
    code: "INVALID_REQUEST",
    message,
    details: { code: "cron_declaration_exists", ownedByCaller: false, mutationAccepted: false },
  });
  retainGatewayResponsePayload(refusal, undefined);
  callGatewayMock.mockRejectedValueOnce(refusal);
  const job = { ...structuredClone(brief), declarationKey: "taken" };
  expect((await tool.execute("taken", { action: "add", position: 1, job })).details).toEqual({
    created: false,
    updated: false,
    existing: { ownedByCaller: false },
    message,
  });
  callGatewayMock.mockResolvedValueOnce({ ...brief, enabled: true, id: "corrected" });
  expect(
    (
      await tool.execute("corrected", {
        action: "add",
        position: 1,
        job: { ...job, declarationKey: "mine" },
      })
    ).details,
  ).toMatchObject({ automationCreation: { status: "created", jobId: "corrected" } });
});
