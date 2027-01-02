import { describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  callGatewayMock,
  executeCron,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";

installCronToolTestFixture();

const creator = {
  agentSessionKey: "agent:main:main",
  creatorToolAllowlist: ["execute_code", "read", "write"],
  creatorToolAllowlistCaptureRef: {
    value: { version: 1 as const, source: "final-executable-surface" as const },
  },
};

function job(toolsAllow: string[] | undefined = ["execute_code"]) {
  return {
    name: "Reference lookup",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "Read the installed reference.", toolsAllow },
  };
}

it.each(["add", "update"] as const)(
  "adds configured tools before the %s request reaches publication",
  async (action) => {
    setRuntimeConfigSnapshot({ cron: { defaultTools: ["read", "read"] } });
    const input = { action, id: "routine", job: job() };
    const original = structuredClone(input);
    await executeCron(input, creator);
    expect(input).toEqual(original);
    const request = readGatewayCall();
    expect(request.method).toBe(`cron.${action}`);
    const shape = action === "add" ? request.params : request.params?.patch;
    expect(shape).toMatchObject({ payload: { toolsAllow: ["execute_code", "read"] } });
    expect(shape).not.toHaveProperty("payload.toolsAllowIsDefault");
    expect(shape).not.toHaveProperty("toolsAllowMode");
  },
);

it.each([
  { action: "add", mode: "exact", toolsAllow: ["execute_code"] },
  { action: "update", mode: "exact", toolsAllow: ["execute_code"] },
  { action: "add", mode: undefined, toolsAllow: [] },
  { action: "update", mode: undefined, toolsAllow: [] },
])("preserves the explicit restriction %j", async ({ action, mode, toolsAllow }) => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
  await executeCron({ action, id: "routine", toolsAllowMode: mode, job: job(toolsAllow) }, creator);
  const shape = action === "add" ? readGatewayCall().params : readGatewayCall().params?.patch;
  expect(shape).toMatchObject({ payload: { toolsAllow } });
  expect(readGatewayCall().params).not.toHaveProperty("toolsAllowMode");
});

it.each(["add", "update"] as const)(
  "keeps a flat %s opt-out out of the published shape",
  async (action) => {
    setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
    const input = { action, id: "routine", toolsAllowMode: "exact", ...job() };
    const original = structuredClone(input);
    await executeCron(input, creator);
    const request = readGatewayCall();
    const shape = action === "add" ? request.params : request.params?.patch;
    expect(shape).toMatchObject({ payload: { toolsAllow: ["execute_code"] } });
    expect(shape).not.toHaveProperty("toolsAllowMode");
    expect(request.params).not.toHaveProperty("toolsAllowMode");
    expect(input.payload).toEqual(original.payload);
  },
);

it("keeps creation unchanged when defaults are not configured", async () => {
  await executeCron({ action: "add", job: job() }, creator);
  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["execute_code"] } });
});

it("keeps an omitted selection on the native default policy", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
  const input = {
    ...job(),
    payload: { kind: "agentTurn", message: "Use the native default policy." },
  };
  await executeCron({ action: "add", job: input }, creator);
  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["*"] } });
});

it("rejects an invalid opt-out mode before publishing a selection", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
  await expect(
    executeCron({ action: "add", toolsAllowMode: "restricted", job: job() }, creator),
  ).rejects.toThrow('toolsAllowMode must be "exact" or omitted');
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("does not add tools to a revision that leaves the saved tool selection alone", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
  await executeCron({ action: "update", id: "routine", job: { name: "Renamed" } }, creator);
  expect(readGatewayCall()).toEqual({
    method: "cron.update",
    params: { id: "routine", patch: { name: "Renamed" } },
  });
});

it("does not grant a configured default outside the creator's executable surface", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["read"] } });
  await expect(
    executeCron(
      { action: "add", job: job() },
      { ...creator, creatorToolAllowlist: ["execute_code"] },
    ),
  ).rejects.toThrow('Requested automation tool "read" cannot be carried');
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it.each(["add", "update"] as const)(
  "names an unavailable native tool on %s without complete MCP capture",
  async (action) => {
    await expect(
      executeCron(
        { action, id: "routine", job: job(["read", "exec", "process"]) },
        {
          creatorToolAllowlist: [
            { name: "read" },
            {
              name: "exec",
              aliasName: "gateway_exec",
              execTarget: { host: "gateway", ask: "always" },
            },
          ],
          creatorToolAllowlistCaptureRef: {},
        },
      ),
    ).rejects.toThrow('Requested automation tool "process" cannot be carried');
    expect(callGatewayMock).not.toHaveBeenCalled();
  },
);

describe.each(["add", "update"] as const)("stream %s authority", (action) => {
  it.each([
    {
      toolsAllow: ["read", "exec", "process"],
      reason: 'Requested automation tool "process" cannot be carried',
    },
    { toolsAllow: ["read", "exec"], reason: "Configured MCP authority is unavailable" },
    { toolsAllow: ["process", "notes__read"], reason: "Configured MCP authority is unavailable" },
  ])("checks the selection before saving $toolsAllow", async ({ toolsAllow, reason }) => {
    if (action === "update") {
      callGatewayMock.mockResolvedValueOnce(job(["read"]));
    }
    const schedule = { kind: "stream", command: ["node", "events.mjs"] };
    await expect(
      executeCron(
        { action, id: "routine", job: { ...job(toolsAllow), schedule } },
        { creatorToolAllowlist: ["read", "exec"], creatorToolAllowlistCaptureRef: {} },
      ),
    ).rejects.toThrow(reason);
    expect(callGatewayMock).toHaveBeenCalledTimes(action === "update" ? 1 : 0);
    if (action === "update") {
      expect(readGatewayCall().method).toBe("cron.get");
    }
  });
});

describe.each([
  { name: "process", tools: [{ name: "notes_lookup", pluginId: "process" }] },
  { name: "write", tools: ["apply_patch"] },
  { name: "read", tools: ["skills_read"] },
])("indirect creator match for $name", ({ name, tools }) => {
  it.each(["add", "update"] as const)("requires creator authority on %s", async (action) => {
    if (action === "update") {
      callGatewayMock.mockResolvedValueOnce(job(["read"]));
    }
    await expect(
      executeCron(
        { action, id: "routine", job: job([name]) },
        { creatorToolAllowlist: tools, creatorToolAllowlistCaptureRef: {} },
      ),
    ).rejects.toThrow("Configured MCP authority is unavailable");
    expect(callGatewayMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: `cron.${action}` }),
      expect.anything(),
    );
  });
});

it.each([
  { tools: undefined, requested: ["process"] },
  { tools: ["read"], requested: ["read", "notes__read"] },
])("still requires creator authority for $requested", async ({ tools, requested }) => {
  await expect(
    executeCron(
      { action: "add", job: job(requested) },
      { creatorToolAllowlist: tools, creatorToolAllowlistCaptureRef: {} },
    ),
  ).rejects.toThrow("Configured MCP authority is unavailable");
  expect(callGatewayMock).not.toHaveBeenCalled();
});
