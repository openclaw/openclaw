import { expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../test/helpers/cron/service-regression-fixtures.js";
import { createDefaultDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { CronHumanOwnerUnavailableError } from "../cron/human-owner.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { ensureOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "./server-cron.js";

it("runs an automation without a saved sign-in only while its owner can still sign in", async ({
  onTestFinished,
}) => {
  onTestFinished(clearRuntimeConfigSnapshot);
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const alice = ensureProfileForEmail("alice@example.test");
      const linked = ensureProfileForEmail("linked@example.test");
      linkUserChannelIdentity(linked.id, {
        channelId: "telegram",
        accountId: "default",
        senderId: "42",
      });
      const accountOnly = ensureOpenClawIdUserProfile({ accountId: "acct", email: null }, {});
      let cfg: OpenClawConfig;
      const allow = (user: string) => {
        cfg = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
          gateway: {
            openclawId: { enabled: true },
            auth: {
              mode: "trusted-proxy",
              trustedProxy: { userHeader: "x-forwarded-user", allowUsers: [user] },
            },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        return cfg;
      };
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.resolveGatewayContext = () => context;
      const { cron } = buildGatewayCronService({
        cfg: allow("alice@example.test"),
        storePath: state.path("cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        deps: createDefaultDeps(),
        broadcast: vi.fn(),
        resolveGatewayContext: () => context,
      });
      context.cron = cron;
      const save = (profileId?: string) =>
        cron.add(
          {
            name: "nightly",
            enabled: true,
            agentId: "main",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "command", argv: [process.execPath, "--version"] },
          },
          profileId
            ? { createdActor: { type: "human", source: "profile", id: profileId } }
            : undefined,
        );
      const run = async (id: string) => {
        await cron.run(id, "force");
        return await cron.readJob(id);
      };
      try {
        const job = await save(alice.id);
        expect((await run(job.id))?.state.lastStatus).toBe("ok");

        allow("bob@example.test");
        expect(await run(job.id)).toMatchObject({
          enabled: true,
          state: {
            lastStatus: "error",
            lastError: expect.stringContaining(
              "The access of the person who started it has ended.",
            ),
          },
        });
        expect((await run((await save(accountOnly.id)).id))?.state.lastError).toContain(
          "Your access to this Gateway cannot be checked right now.",
        );
        for (const owner of [undefined, linked.id]) {
          expect((await run((await save(owner)).id))?.state.lastStatus).toBe("ok");
        }

        allow("alice@example.test");
        expect((await run(job.id))?.state.lastStatus).toBe("ok");
      } finally {
        await cron.stopAndDrain?.();
      }
    },
  );
});

it.each([false, true])(
  "reports an owner's ended sign-in as an owner problem (retry=%s)",
  async (retry) => {
    const state = createCronRegressionState({
      storePath: "/tmp/cron-owner-sign-in.json",
      runIsolatedAgentJob: vi.fn(),
      admitScheduledOccurrence: async () => {
        throw new CronHumanOwnerUnavailableError("requester-access-ended", retry);
      },
    });
    expect(await executeJobCore(state, makeCronJob({}))).toMatchObject({
      status: "error",
      executionStarted: false,
      failureNotificationDetail: { kind: "human-owner-unavailable", catalogUnavailable: retry },
    });
  },
);
