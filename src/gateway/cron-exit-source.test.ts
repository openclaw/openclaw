import path from "node:path";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronService } from "../cron/service.js";
import { resolveCronOperatorExecutionRevision } from "../cron/service/jobs-tool-policy.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { withCronHostProcessSource } from "./cron-command-source.js";
import { createCronExitWatchers } from "./cron-exit-watchers.js";
import { fakeSupervisor } from "./cron-stream-watchers.test-helpers.js";
import { recoveryFixture } from "./operator-run-recovery.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

it("restores an exit watch's requester at each start and retains its Stop custody", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const email = "watch-requester@example.test";
      const cfg: OpenClawConfig = {
        gateway: {
          auth: {
            mode: "trusted-proxy",
            identityScopes: { [email]: ["operator.admin"] },
            trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email] },
          },
          roles: {
            default: "isolated",
            definitions: {
              host: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
              isolated: {
                scopes: ["operator.write"],
                agents: "*",
                sessions: { others: "write" },
                sandbox: "required",
              },
            },
          },
        },
      };
      const requester = await ensureCanonicalUserProfileForEmail(email);
      await setCanonicalUserProfileRole(requester.id, "host");
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const { snapshot } = await recoveryFixture(stateDir, requester.id, {
        context,
        config: cfg,
        tokenlessDevice: true,
        trustedProxyUser: email,
      });
      const scheduler = createTestGatewayScheduler();
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler,
        cronEnabled: false,
        defaultAgentId: "main",
        log: { debug() {}, info() {}, warn() {}, error() {} },
        enqueueSystemEvent() {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      context.cron = cron;
      const fake = fakeSupervisor();
      const refusal = vi.fn(async () => {});
      const fire = vi.fn(async () => {});
      const watcher = createCronExitWatchers(
        {
          runUnderSource: (job, sourceGuard, run) =>
            withCronHostProcessSource(
              { job, deliveryAttemptFence: null, sourceGuard },
              resolveGatewayContext,
              run,
            ),
          getDefaultAgentId: () => "main",
          getJob: (id) => cron.getJob(id),
          getProcessSupervisor: () => fake.supervisor,
          fireOnExit: fire,
          updateWatcherState: refusal,
          logger: { info() {}, warn() {} },
        },
        scheduler,
      );
      try {
        const saved = await cron.add(
          {
            name: "Watched command",
            enabled: true,
            agentId: "main",
            schedule: { kind: "on-exit", command: "fixture-command" },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "Handle exit" },
            delivery: { mode: "none" },
          },
          {
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "watch-creation",
              snapshot,
            },
          },
        );
        const stored = () => cron.getJob(saved.id)!;
        watcher.reconcile([stored()]);
        await vi.waitFor(() => expect(fake.runs).toHaveLength(1));
        await watcher.cancelAll();
        expect(fire).not.toHaveBeenCalled();

        await setCanonicalUserProfileRole(requester.id, "isolated");
        watcher.reconcile([stored()]);
        await vi.waitFor(() =>
          expect(refusal).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              lastError: expect.stringContaining("saved permissions require a sandbox"),
            }),
          ),
        );
        expect(fake.runs).toHaveLength(1);
        expect(watcher.activeJobIds()).toEqual([]);

        await setCanonicalUserProfileRole(requester.id, "host");
        await cron.update(
          saved.id,
          {},
          {
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "watch-reauthorization",
              snapshot,
            },
            operatorSourceCaptured: true,
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(stored()),
          },
        );
        watcher.reconcile([stored()]);
        await vi.waitFor(() => expect(fake.runs).toHaveLength(2));
        await stopWorkStartedBy(context, { profileId: requester.id, stopReason: "access-reduced" });
        expect(fake.runs[1]!.cancel).toHaveBeenCalled();
        await watcher.cancelAll();
        expect(fire).not.toHaveBeenCalled();
      } finally {
        await watcher.cancelAll();
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});
