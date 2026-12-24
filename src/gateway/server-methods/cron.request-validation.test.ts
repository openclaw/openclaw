import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { CRON_AGENT_SELECTION_REQUIRED_MESSAGE } from "../../cron/agent-id.js";
import { cronTestDeps } from "../../cron/service.fixture-builders.test-support.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareUserProfileCatalogForTest } from "../../test-utils/user-profile-catalog.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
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

it("tells operators how to select an agent when a new job has no owner", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const owner = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const catalog = await prepareUserProfileCatalogForTest();
    using _ = { [Symbol.dispose]: catalog.release };
    const cfg: OpenClawConfig = {
      gateway: { auth: { mode: "none" } },
      agents: { ownership: "explicit", entries: { ops: {}, dev: {} } },
    };
    setRuntimeConfigSnapshot(cfg);
    const cron = new CronService(
      cronTestDeps({
        storePath: state.path("cron", "jobs.json"),
        resolveDefaultAgentId: () => tryResolveAmbientOwnerAgentId(cfg),
      }),
    );
    const client = createOperatorClient({
      profileId: owner.id,
      scopes: ["operator.admin"],
    });
    client.authenticatedUserId = undefined;
    client.authenticatedUserProfile = undefined;
    client.internal = { isLocalClient: true };
    client.authPolicy = captureGatewayAuthPolicy(cfg, { role: "operator", authMethod: "none" });
    const context = createDirectChatContext({ cron, getRuntimeConfig: () => cfg });
    const device = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
    const params = {
      name: "ownerless",
      enabled: false,
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "ping" },
      delivery: { mode: "none" },
    };
    const respond = vi.fn<RespondFn>();
    try {
      await expectDefined(
        cronHandlers["cron.add"],
        "cron handler",
      )({
        req: { type: "req", id: "ownerless", method: "cron.add", params },
        params,
        respond,
        context,
        client,
        hasCurrentClientAuthority: device.isCurrent,
        isWebchatConnect: () => false,
      });
      expect(respond.mock.calls[0]?.[2]).toMatchObject({
        code: "INVALID_REQUEST",
        message: `invalid cron.add params: ${CRON_AGENT_SELECTION_REQUIRED_MESSAGE}`,
      });
      expect(await cron.list({ includeDisabled: true })).toEqual([]);
    } finally {
      device.release();
      cron.stop();
    }
  });
});
