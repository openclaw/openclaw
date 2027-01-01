import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { runWithCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { cronTestDeps } from "../../cron/service.fixture-builders.test-support.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveCronRequesterExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createCronCreatorAuthorityRunScope,
  mintCronCreatorAuthorityGrant,
} from "../cron-creator-authority-grant.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { assertValidCronUpdatePatch } from "./cron-input-validation.js";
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
        expect(resolveCronRequesterExecutionRevision(preview)).toBe(
          resolveCronRequesterExecutionRevision(saved),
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

it.each(["cron.add", "cron.update"] as const)(
  "refuses a guest's session event through %s",
  async (method) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sessionKey = "agent:main:invited";
      const cron = new CronService(cronTestDeps({ storePath: state.path("cron", "jobs.json") }));
      try {
        const definition = {
          ...createHistoryJob("main", sessionKey),
          payload: { kind: "agentTurn" as const, message: "Must not outlive the invitation" },
        };
        const job = await cron.add(definition, { saver: { profileId: "participant" } });
        const before = structuredClone(await cron.readJob(job.id));
        const client = createCronCallerClient("main", undefined, sessionKey);
        client.internal!.operatorRunAuthority = createParticipationTestAuthority(
          { kind: "send", profileId: "participant", sessionKey },
          ["operator.cron"],
        );
        const params =
          method === "cron.add"
            ? { ...definition, payload: { kind: "systemEvent", text: "Report" } }
            : {
                id: job.id,
                patch: {
                  sessionTarget: "main",
                  payload: { kind: "systemEvent", text: "Report" },
                },
              };
        const identity = client.internal!.agentRuntimeIdentity!;
        const scope = createCronCreatorAuthorityRunScope(
          identity.operationalRunInstance.runId,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { personalProfileId: "participant", personalEditsOnly: true },
        );
        const respond = vi.fn<RespondFn>();
        const call = async () =>
          await expectDefined(
            cronHandlers[method],
            "cron handler",
          )({
            req: { type: "req", id: "guest", method, params },
            params,
            respond,
            context: createDirectChatContext({ cron, getRuntimeConfig: () => ({}) }),
            client,
            isWebchatConnect: () => false,
          });
        if (method === "cron.update") {
          await runWithCronCreatorAuthorityCapability(scope, async () => {
            identity.cronCreatorAuthorityGrant = mintCronCreatorAuthorityGrant(
              scope,
              undefined,
              undefined,
              undefined,
              "requester",
            );
            await call();
          });
        } else {
          await call();
        }
        expect(respond.mock.calls[0]?.[0]).toBe(false);
        expect(respond.mock.calls[0]?.[2]?.message).toMatch(/Guests can’t create automations/);
        expect(await cron.readJob(job.id)).toEqual(before);
        expect(await cron.list({ includeDisabled: true })).toHaveLength(1);
      } finally {
        cron.stop();
      }
    });
  },
);
