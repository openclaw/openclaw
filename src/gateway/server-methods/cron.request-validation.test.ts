import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { cronTestDeps } from "../../cron/service.fixture-builders.test-support.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { assertValidCronUpdatePatch, captureCronCreatorSession } from "./cron-input-validation.js";
import { createHistoryJob } from "./cron-read.test-support.js";
import { cronHandlers } from "./cron.js";
import { createCronCallerClient } from "./cron.validation.test-support.js";
import type { RespondFn } from "./types.js";

describe("cron request validation", () => {
  it("authorizes the same failure topic that a cross-chat edit saves", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cron = new CronService(cronTestDeps({ storePath: state.path("cron", "jobs.json") }));
      try {
        const job = await cron.add({
          ...createHistoryJob("main", "agent:main:owner"),
          delivery: { mode: "announce", channel: "telegram", to: "-1001111111111", threadId: 33 },
          failureAlert: { after: 1, threadId: 41 },
        });
        const patch = { delivery: { to: "-1002222222222", threadId: 77 } };
        const preview = await assertValidCronUpdatePatch({ cfg: {}, currentJob: job, patch });
        const saved = await cron.update(job.id, patch);
        expect(saved.failureAlert).toMatchObject({ threadId: 77 });
        expect(resolveCronOperatorExecutionRevision(preview)).toBe(
          resolveCronOperatorExecutionRevision(saved),
        );
      } finally {
        cron.stop();
      }
    });
  });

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
