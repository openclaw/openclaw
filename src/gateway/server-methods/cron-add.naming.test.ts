import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import {
  agentTurnCronParams,
  createCronCallerClient,
  createCronTestContext,
  createCronTestInvoker,
  expectCronSuccess,
  requireCronAddPayload,
} from "./cron.validation.test-support.js";

const getRuntimeConfig = vi.hoisted(() =>
  vi.fn<() => OpenClawConfig>(() => ({}) as OpenClawConfig),
);
const complete = vi.hoisted(() =>
  vi.fn<typeof import("../../agents/utility-completion.js").runUtilityCompletion>(),
);
const modelConfig: OpenClawConfig = {
  agents: { defaults: { model: "openai/gpt-main", utilityModel: "openai/gpt-mini" } },
};
function modelReply(text: string) {
  return {
    text,
    provider: "openai",
    model: "gpt-mini",
    owner: { kind: "harness", id: "fixture" },
  } as const;
}

vi.mock("../../config/config.js", async () => ({
  ...(await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js")),
  getRuntimeConfig,
}));

vi.mock("../../cron/delivery-preview.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cron/delivery-preview.js")>()),
  resolveCronDeliveryFailurePreview: async () => undefined,
  resolveCronDeliveryPreview: async () => ({ label: "not requested", detail: "not requested" }),
  resolveCronDeliveryPreviews: async () => ({}),
}));
vi.mock(import("../../agents/utility-completion.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runUtilityCompletion: complete,
}));

import { cronHandlers } from "./cron.js";
import type { GatewayClient } from "./types.js";

const invokeCron = createCronTestInvoker(cronHandlers, getRuntimeConfig);

const uiClient: GatewayClient = {
  connect: gatewayConnect(["operator.cron"]),
  internal: {
    authenticatedControlUi: true,
    operatorRunAuthority: createTestOperatorAuthority({
      profileId: "synthetic-operator",
      scopes: ["operator.cron"],
    }),
  },
};

async function addJob(params: Record<string, unknown>, client: GatewayClient = uiClient) {
  const context = createCronTestContext(undefined, getRuntimeConfig);
  const { respond } = await invokeCron("cron.add", params, { context, client });
  expectCronSuccess(respond);
  return requireCronAddPayload(context);
}

function unnamedParams(message: string) {
  const { name: _name, ...params } = agentTurnCronParams({
    payload: { kind: "agentTurn", message, toolsAllow: [] },
  });
  return params;
}

describe("cron.add naming", () => {
  beforeEach(() => {
    complete.mockReset();
    getRuntimeConfig.mockReturnValue(modelConfig);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names an unnamed automation from its prompt", async () => {
    complete.mockResolvedValue(modelReply("Morning inbox summary"));
    const job = await addJob(unnamedParams("Summarize my inbox every morning"));

    expect(job.name).toBe("Morning inbox summary");
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentId: "main",
        prompt: JSON.stringify({ conversationLabelSource: "Summarize my inbox every morning" }),
        operatorAuthority: uiClient.internal?.operatorRunAuthority,
      }),
    );
  });

  it("keeps the prompt-derived name when no model answers", async () => {
    complete.mockResolvedValue(modelReply(""));
    const job = await addJob(
      agentTurnCronParams({
        name: "   ",
        payload: { kind: "agentTurn", message: "Water the garden\nthen report" },
      }),
    );

    expect(job.name).toBe("Water the garden");
  });

  it.each([
    ["an authored name", { name: "Garden check" }],
    ["a declaration key", { name: undefined, declarationKey: "garden-check" }],
  ])("does not generate a name for %s", async (_scenario, overrides) => {
    const job = await addJob(agentTurnCronParams(overrides));

    expect(complete).not.toHaveBeenCalled();
    expect(job.name).toBe(overrides.name ?? "hello");
  });

  it.each([
    ["defaults", {}, 5_000],
    ["90s session title", { "session-title": 90_000 }, 5_000],
    ["short cron override", { "session-title": 90_000, "gateway.cron-add-naming": 500 }, 500],
    ["long cron override", { "session-title": 1_000, "gateway.cron-add-naming": 65_000 }, 65_000],
  ] as const)("saves and replies at the naming cutoff: %s", async (_case, timeouts, waitMs) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    getRuntimeConfig.mockReturnValue({ ...modelConfig, timeouts });
    const started = createDeferred();
    complete.mockImplementation(async () => {
      started.resolve();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 75_000);
      });
      return modelReply("Too late");
    });
    const context = createCronTestContext(undefined, getRuntimeConfig);
    const respond = vi.fn();
    const request = invokeCron("cron.add", unnamedParams("Water the garden"), {
      context,
      client: uiClient,
      respond,
    });
    await awaitGateBeforeSettlement(started.promise, request, "expected naming model to start");
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(context.cron.add).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      true,
      expect.objectContaining({ id: "cron-1", name: "Water the garden" }),
      undefined,
    );
    await request;
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: waitMs }));
    expect(complete.mock.calls[0]?.[0].abortSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(75_000 - waitMs);
    expect(complete).toHaveBeenCalledOnce();
    expect(context.committedAdds.map((job) => job.name)).toEqual(["Water the garden"]);
    expect(context.committedUpdates).toEqual([]);
    expect(respond).toHaveBeenCalledOnce();
  });

  it("leaves agent callers to name their own jobs", async () => {
    const job = await addJob(unnamedParams("Water the garden"), createCronCallerClient("main"));

    expect(complete).not.toHaveBeenCalled();
    expect(job.name).toBe("Water the garden");
  });

  it("keeps unnamed CLI requests local even with the same operator grant", async () => {
    const job = await addJob(unnamedParams("Water the garden"), {
      connect: gatewayConnect(["operator.cron"], { id: "cli", mode: "cli" }),
      internal: { operatorRunAuthority: uiClient.internal?.operatorRunAuthority },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(job.name).toBe("Water the garden");
  });

  it("keeps the deterministic name if there is no operator grant for inference", async () => {
    const job = await addJob(unnamedParams("Water the garden"), {
      connect: uiClient.connect,
      internal: { authenticatedControlUi: true },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(job.name).toBe("Water the garden");
  });
});
