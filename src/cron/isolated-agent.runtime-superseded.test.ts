import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSessionModelSwitchError } from "../agents/live-model-switch-error.js";
import { createMediaGenerationOperation } from "../agents/media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../agents/media-generation-activity.test-support.js";
import { getPreparedModelRuntimePluginGeneration } from "../agents/prepared-model-runtime-generation-scope.js";
import {
  PreparedModelRuntimePublicationSupersededError,
  PreparedModelRuntimeSupersededBeforeRequestError,
} from "../agents/prepared-model-runtime.errors.js";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
} from "../agents/test-helpers/model-fallback-runner.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginRuntimeExecutionFrame } from "../plugins/runtime/execution-frame.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  makeIsolatedAgentJobFixture,
  makeIsolatedAgentParamsFixture,
} from "./isolated-agent/job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import * as h from "./isolated-agent/run.test-harness.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const { resolveAgentDir } = await import("./isolated-agent/run.runtime.js");

describe("isolated cron runtime readmission", () => {
  setupRunCronIsolatedAgentTurnSuite();
  let state: OpenClawTestState;
  let cfg: OpenClawConfig;

  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "cron-runtime-readmission",
      prepareProfileCatalog: true,
    });
    cfg = {
      agents: {
        entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
        defaults: { model: "openai/gpt-5.4" },
      },
    };
    vi.mocked(resolveAgentDir).mockReturnValue(state.agentDir());
    h.mockRunCronFallbackPassthrough();
  });

  afterEach(async () => {
    resetGeneratedMediaTaskActivityForTests();
    await state.cleanup();
  });

  const run = (abortSignal?: AbortSignal) =>
    runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        cfg,
        abortSignal,
        agentId: "main",
        job: makeIsolatedAgentJobFixture({ agentId: "main", delivery: { mode: "none" } }),
      }),
    );

  it("runs once when the runtime remains current", async () => {
    const result = await run();

    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it.each(["publication", "before-request"])(
    "readmits a %s supersede outside the stale runtime scopes",
    async (kind) => {
      const superseded = new PreparedModelRuntimePublicationSupersededError(
        "Selected account catalog changed",
      );
      h.runEmbeddedAgentMock.mockImplementationOnce(async (request) => {
        expect(getPreparedModelRuntimePluginGeneration()).toBeDefined();
        expect(getPluginRuntimeExecutionFrame()?.generationRegistry).toBeDefined();
        request.userTurnTranscriptRecorder.markBlocked();
        throw kind === "before-request"
          ? new PreparedModelRuntimeSupersededBeforeRequestError(superseded)
          : superseded;
      });
      h.runEmbeddedAgentMock.mockImplementationOnce(async () => {
        expect(getPreparedModelRuntimePluginGeneration()).toBeUndefined();
        expect(getPluginRuntimeExecutionFrame()?.generationRegistry).toBeUndefined();
        return { payloads: [{ text: "fresh runtime reply" }], meta: { agentMeta: {} } };
      });

      const result = await run();

      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
      const [first, second] = h.runEmbeddedAgentMock.mock.calls.map(([request]) => request);
      expect(second).toMatchObject({
        runId: first.runId,
        sessionId: first.sessionId,
        sessionKey: first.sessionKey,
        prompt: first.prompt,
        preparedRunAdmission: first.preparedRunAdmission,
      });
      expect(second.userTurnTranscriptRecorder).toBe(first.userTurnTranscriptRecorder);
      expect(second.suppressNextUserMessagePersistence).toBe(true);
    },
  );

  it("prepares again once when the runtime is replaced during preparation", async () => {
    h.loadModelCatalogOwnerMock.mockRejectedValueOnce(
      new PreparedModelRuntimePublicationSupersededError(
        "Startup published the configured runtime",
      ),
    );

    const result = await run();

    expect(result.status, result.error).toBe("ok");
    expect(h.loadModelCatalogOwnerMock).toHaveBeenCalledTimes(2);
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it("records a second supersede during preparation as an error", async () => {
    const superseded = new PreparedModelRuntimePublicationSupersededError("Runtime changed again");
    h.loadModelCatalogOwnerMock.mockRejectedValueOnce(superseded).mockRejectedValueOnce(superseded);

    const result = await run();

    expect(result.status).toBe("error");
    expect(result.error).toContain("Runtime changed again");
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("records a second consecutive supersede as an error", async () => {
    h.runEmbeddedAgentMock.mockRejectedValue(
      new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed"),
    );

    const result = await run();

    expect(result.status).toBe("error");
    expect(result.error).toContain("Selected account catalog changed");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry an unrelated error", async () => {
    h.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("provider request failed"));

    const result = await run();

    expect(result.status).toBe("error");
    expect(result.error).toContain("provider request failed");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it.each(["model request", "tool execution", "message delivery"])(
    "does not replay a superseded run after %s started",
    async (effect) => {
      const execute = vi.fn();
      h.runEmbeddedAgentMock.mockImplementation(async (request) => {
        await request.onExecutionStarted?.();
        execute(effect);
        throw new PreparedModelRuntimePublicationSupersededError(
          "Selected account catalog changed",
        );
      });

      const result = await run();

      expect(result.status).toBe("error");
      expect(result.error).toContain("Selected account catalog changed");
      expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledExactlyOnceWith(effect);
      expect(h.dispatchCronDeliveryMock).not.toHaveBeenCalled();
    },
  );

  it("does not readmit a before-request supersede after an earlier candidate executed", async () => {
    const executeTool = vi.fn();
    h.runEmbeddedAgentMock.mockImplementationOnce(async (request) => {
      await request.onExecutionStarted?.();
      executeTool();
      throw new Error("provider request failed");
    });
    h.runEmbeddedAgentMock.mockRejectedValue(
      new PreparedModelRuntimeSupersededBeforeRequestError(
        new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed"),
      ),
    );
    h.runWithModelFallbackMock.mockImplementationOnce(async (params) => {
      await expect(runInitialModelFallbackAttempt(params)).rejects.toThrow(
        "provider request failed",
      );
      return {
        result: await runFallbackModelAttempt(params, params.provider, params.model, "rate_limit"),
        provider: params.provider,
        model: params.model,
        attempts: [],
      };
    });

    const result = await run();

    expect(result.status).toBe("error");
    expect(result.error).toContain("Selected account catalog changed");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledOnce();
    expect(h.dispatchCronDeliveryMock).not.toHaveBeenCalled();
  });

  it("does not replay a superseded run that committed media", async () => {
    const mediaRunId = "cron-supersede-media";
    h.runEmbeddedAgentMock.mockImplementationOnce(async (request) => {
      createMediaGenerationOperation({
        taskId: "synthetic-media-task",
        runId: mediaRunId,
        taskKind: "image",
        requesterSessionKey: request.sessionKey,
        status: "succeeded",
      });
      throw new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed");
    });

    const result = await run();

    expect(result.status).toBe("error");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "retains readmission eligibility across a live model switch (execution started: %s)",
    async (started) => {
      h.runEmbeddedAgentMock.mockImplementationOnce(async (request) => {
        if (started) {
          await request.onExecutionStarted?.();
        }
        throw new LiveSessionModelSwitchError({ provider: "openai", model: "gpt-5.4" });
      });
      h.runEmbeddedAgentMock.mockRejectedValueOnce(
        new PreparedModelRuntimeSupersededBeforeRequestError(
          new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed"),
        ),
      );

      const result = await run();

      expect(result.status).toBe(started ? "error" : "ok");
      expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(started ? 2 : 3);
      expect(h.dispatchCronDeliveryMock).toHaveBeenCalledTimes(started ? 0 : 1);
    },
  );

  it("does not reset the readmission budget after a live model switch", async () => {
    const superseded = new PreparedModelRuntimePublicationSupersededError(
      "Selected account catalog changed",
    );
    h.runEmbeddedAgentMock.mockRejectedValueOnce(superseded);
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      new LiveSessionModelSwitchError({ provider: "openai", model: "gpt-5.4" }),
    );
    h.runEmbeddedAgentMock.mockRejectedValueOnce(superseded);

    const result = await run();

    expect(result.status).toBe("error");
    expect(result.error).toContain("Selected account catalog changed");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(3);
  });

  it("does not readmit a superseded run after cancellation", async () => {
    const controller = new AbortController();
    h.runEmbeddedAgentMock.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled synthetic run"));
      throw new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed");
    });

    const result = await run(controller.signal);

    expect(result.status).toBe("error");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });
});
