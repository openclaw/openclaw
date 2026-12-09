import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import {
  captureCronCreatorSession,
  normalizeCronAddRequest,
  normalizeCronUpdateRequest,
} from "./cron-input-validation.js";
import { createHistoryJob } from "./cron-read.test-support.js";
import { cronHandlers } from "./cron.js";
import {
  createCronCallerClient,
  createCronJob,
  createCronTestInvoker,
  createCronTestContext,
  expectCronSuccess,
  expectResponseError,
} from "./cron.validation.test-support.js";
import type { RespondFn } from "./types.js";

describe("cron request validation", () => {
  describe.each(["cron.add", "cron.update"] as const)("%s timeout requests", (method) => {
    it.each(["agentTurn", "systemEvent", "command"] as const)("%s", (kind) => {
      for (const timeoutSeconds of [undefined, -1, 0, 30, 119, 120, 121]) {
        const payload = {
          kind,
          ...(kind === "agentTurn"
            ? { message: "hello" }
            : kind === "command"
              ? { argv: ["echo", "hello"] }
              : { text: "hello" }),
          ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        };
        const normalize = () =>
          method === "cron.add"
            ? normalizeCronAddRequest({ payload, schedule: { kind: "every", everyMs: 60_000 } })
                .candidate
            : normalizeCronUpdateRequest({ id: "cron-1", patch: { payload } }).normalizedPatch;
        if (kind === "agentTurn" && timeoutSeconds !== undefined && timeoutSeconds < 120) {
          expect(normalize).toThrow("at least 120 seconds");
        } else if (kind === "command" && timeoutSeconds === -1) {
          expect(normalize).toThrow("non-negative number");
        } else {
          expect(normalize()).toMatchObject({
            payload: kind === "systemEvent" ? { kind, text: "hello" } : payload,
          });
          if (kind === "systemEvent" || timeoutSeconds === undefined) {
            expect(normalize()).not.toHaveProperty("payload.timeoutSeconds");
          }
        }
      }
    });
  });
  const invoke = createCronTestInvoker(cronHandlers, () => ({}));
  it.each([0, 30, 120])(
    "binds a kindless %is timeout to the stored job before mutation",
    async (timeoutSeconds) => {
      for (const payload of [
        { kind: "agentTurn", message: "run" },
        { kind: "command", argv: ["echo", "hello"] },
      ] as const) {
        const currentJob = createCronJob({
          payload: payload.kind === "command" ? { ...payload, argv: [...payload.argv] } : payload,
        });
        const context = createCronTestContext(currentJob, () => ({}));
        context.cron.update.mockImplementation(async (_id, patch) => {
          applyJobPatch(currentJob, patch);
          return currentJob;
        });
        const { respond } = await invoke(
          "cron.update",
          { id: currentJob.id, patch: { payload: { timeoutSeconds } } },
          { context },
        );
        if (payload.kind === "agentTurn" && timeoutSeconds < 120) {
          expectResponseError(respond, {
            code: "INVALID_REQUEST",
            messageIncludes: "at least 120 seconds",
          });
          expect(context.cron.update).not.toHaveBeenCalled();
        } else {
          expectCronSuccess(respond);
          expect(currentJob.payload).toEqual({ ...payload, timeoutSeconds });
          expect(context.cron.update).toHaveBeenCalledExactlyOnceWith(currentJob.id, {
            payload: { kind: payload.kind, timeoutSeconds },
          });
        }
      }
    },
  );
  it("does not apply a timeout inferred for a command after the job becomes an agent turn", async () => {
    const before = createCronJob({ payload: { kind: "command", argv: ["echo", "hello"] } });
    const after = createCronJob();
    const context = createCronTestContext(after, () => ({}));
    context.cron.readJob.mockResolvedValueOnce(before);
    const { respond } = await invoke(
      "cron.update",
      { id: before.id, patch: { payload: { timeoutSeconds: 30 } } },
      { context },
    );
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      details: {
        code: "CRON_JOB_CHANGED",
        expectedConfigRevision: resolveCronJobConfigRevision(before),
        actualConfigRevision: resolveCronJobConfigRevision(after),
      },
    });
    expect(context.cron.update).not.toHaveBeenCalled();
  });
  it.each([-5, "30", "-5"])(
    "rejects invalid kindless timeout %j without a write",
    async (timeoutSeconds) => {
      const currentJob = createCronJob();
      const { respond, context } = await invoke(
        "cron.update",
        { id: currentJob.id, patch: { payload: { timeoutSeconds } } },
        { currentJob },
      );
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "non-negative number",
      });
      expect(context.committedUpdates).toHaveLength(0);
    },
  );
  it.each(["cron.add", "cron.update"] as const)(
    "%s reports the requested stream shape before any mutation",
    async (method) => {
      const job = {
        name: "application errors",
        schedule: { kind: "stream", path: "/workspace/application.log", pattern: "ERROR" },
        task: { prompt: "Report matching errors" },
      };
      const params = method === "cron.add" ? job : { id: "cron-1", patch: job };
      const cron = new CronService({
        scheduler: createTestGatewayScheduler(),
        storePath: "/synthetic/cron-request-validation",
        cronEnabled: false,
        log: createNoopLogger(),
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn().mockRejectedValue(new Error("unexpected run")),
      });
      const add = vi.spyOn(cron, "add").mockRejectedValue(new Error("unexpected mutation"));
      const update = vi.spyOn(cron, "update").mockRejectedValue(new Error("unexpected mutation"));
      const conditionalUpdate = vi
        .spyOn(cron, "updateWithPrecondition")
        .mockRejectedValue(new Error("unexpected mutation"));
      const respond = vi.fn<RespondFn>();
      await expectDefined(
        cronHandlers[method],
        "cron handler",
      )({
        req: { type: "req", id: "invalid-stream", method, params },
        params,
        respond,
        context: createDirectChatContext({ cron }),
        client: null,
        isWebchatConnect: () => false,
      });
      const error = expectDefined(respond.mock.calls[0]?.[2], "validation error");
      expect(error).toMatchObject({ code: "INVALID_REQUEST" });
      expect(error.message).toContain("required property 'command'");
      expect(error.message).toContain("unexpected property 'path'");
      expect(error.message).toContain("unexpected property 'pattern'");
      expect(error.message).toContain("unexpected property 'task'");
      expect(error.message).not.toContain("required property 'at'");
      if (method === "cron.add") {
        expect(error.message).toContain("required property 'sessionTarget'");
        expect(error.message).toContain("required property 'payload'");
      }
      expect(add).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(conditionalUpdate).not.toHaveBeenCalled();
    },
  );
});

it.each([false, true])(
  "refuses source-less participant system events, preserving ordinary creation (participant=%s)",
  async (participant) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const sessionKey = "agent:main:invited";
      const client = createCronCallerClient("main", undefined, sessionKey);
      if (participant) {
        client.internal!.operatorRunAuthority = createParticipationTestAuthority(
          {
            kind: "send",
            profileId: "participant",
            sessionKey,
          },
          ["operator.cron"],
        );
      }
      const capture = captureCronCreatorSession(
        {
          ...createHistoryJob("main", sessionKey),
          sessionTarget: "main",
          payload: { kind: "systemEvent", text: "Must not escape the original invitation" },
        },
        undefined,
        { client, context: createDirectChatContext({ getRuntimeConfig: () => ({}) }) },
        {},
      );
      if (participant) {
        await expect(capture).rejects.toThrow(/participant|participating/i);
      } else {
        expect((await capture).operatorSource).toBeUndefined();
      }
    });
  },
);
