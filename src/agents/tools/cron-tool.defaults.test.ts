import { expect, it } from "vitest";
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

it.each(["add", "update"] as const)(
  "rejects an app read mixed with wildcard defaults before %s",
  async (action) => {
    setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
    const native = "mcp__codex_apps__calendar_list";
    const input = { action, id: "routine", job: job(["read", native]) };
    callGatewayMock.mockResolvedValue({
      ...job(["read"]),
      id: "routine",
      configRevision: "sha256:initial",
    });
    await expect(executeCron(input, creator)).rejects.toThrow(/toolsAllowMode.*exact/);
    expect(callGatewayMock).not.toHaveBeenCalled();
    await executeCron(
      { ...input, toolsAllowMode: "exact" },
      {
        ...creator,
        creatorToolAllowlist: ["read", native, "write"],
      },
    );
    const params = readGatewayCall().params;
    expect(action === "add" ? params : params?.patch).toMatchObject({
      payload: { toolsAllow: ["read", native] },
    });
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

it.each(["agentTurn", "script"] as const)(
  "applies wildcard defaults to a configured MCP %s discovered on edit",
  async (kind) => {
    setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
    const configured = "mcp__codex_apps__list_sources";
    const payload =
      kind === "script"
        ? { kind, script: "return {};", toolsAllow: [configured] }
        : { kind, message: "List sources.", toolsAllow: [configured] };
    callGatewayMock.mockResolvedValue({
      ...job(),
      id: "routine",
      configRevision: "sha256:initial",
      payload,
    });
    await executeCron(
      { action: "update", id: "routine", job: { payload } },
      {
        ...creator,
        resolveCreatorToolAuthority: async () => ({
          tools: ["read", configured],
          grant: { runId: "creator", token: "fixture" },
          provenance: creator.creatorToolAllowlistCaptureRef.value,
        }),
      },
    );
    expect(readGatewayCall(1)).toMatchObject({
      method: "cron.update",
      params: {
        patch: {
          payload: {
            toolsAllow: kind === "script" ? ["read", configured] : ["*"],
          },
        },
      },
    });
  },
);

it("recognizes a configured literal in the current creator cap under wildcard defaults", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
  const configured = "mcp__codex_apps__list_sources";
  await executeCron(
    { action: "add", job: job([configured]) },
    {
      ...creator,
      creatorToolAllowlist: ["read", configured],
    },
  );
  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["*"] } });
});

it("passes the literal selection to the owner check even when defaults add a wildcard", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
  const name = "mcp__codex_apps__calendar_list";
  await expect(
    executeCron(
      { action: "add", job: job([name]) },
      {
        ...creator,
        resolveCreatorToolAuthority: async (request) => {
          expect(request?.requestedTools).toEqual(expect.arrayContaining([name, "*"]));
          throw new Error("ambiguous selector");
        },
      },
    ),
  ).rejects.toThrow("ambiguous selector");
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("still rejects a native wildcard after resolving overlapping configured tools", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
  await expect(
    executeCron(
      { action: "add", job: job(["mcp__codex_apps__calendar_list"]) },
      {
        ...creator,
        resolveCreatorToolAuthority: async () => ({
          tools: ["read", "mcp__codex_apps__list_sources"],
          grant: { runId: "creator", token: "fixture" },
          provenance: creator.creatorToolAllowlistCaptureRef.value,
        }),
      },
    ),
  ).rejects.toThrow(/wildcard/);
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("matches a configured tool glob with wildcard defaults without granting a native selector", async () => {
  setRuntimeConfigSnapshot({ cron: { defaultTools: ["*"] } });
  const configured = "mcp__codex_apps__list_sources";
  const options = { ...creator, creatorToolAllowlist: ["read", configured] };
  await executeCron({ action: "add", job: job(["mcp__codex_apps__list_*"]) }, options);
  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["*"] } });
  await expect(
    executeCron({ action: "add", job: job(["mcp__codex_apps__calendar_*"]) }, options),
  ).rejects.toThrow(/wildcard/);
});

it("stores the policy name for a configured dispatch alias only with a verified mapping", async () => {
  const name = "mcp__codex_apps__list_sources";
  const aliasName = "configured_" + name;
  const input = { action: "add", job: job([aliasName]) };
  await expect(executeCron(input, { ...creator, creatorToolAllowlist: [name] })).rejects.toThrow(
    /cannot be carried/,
  );
  await executeCron(input, { ...creator, creatorToolAllowlist: [{ name, aliasName }] });
  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: [name] } });
});
