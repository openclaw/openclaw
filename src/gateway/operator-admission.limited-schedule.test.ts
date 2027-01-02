import { expect, it, onTestFinished } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../cron/execution-context-admission.js";
import { RUN_KEY, scheduledTestJob } from "../cron/execution-context-run.test-support.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import type { CronStoredJob } from "../cron/types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runCronHostCommand } from "./cron-host-process.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import { readOperatorRefusalCause } from "./operator-refusal.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

it("refuses an automation once the access policy revokes its owner without configured roles", async () => {
  await withOpenClawTestState({ scenario: "empty" }, async () => {
    const { id: profileId } = ensureProfileForEmail("policy-schedule@example.test");
    const owner = ensureGatewayOwnerProfile("Local owner");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    let revoked = false;
    const signal = new AbortController().signal;
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: "access" }));
    registry.gatewayAccessPolicies.push({
      pluginId: "access",
      source: "fixture",
      policy: {
        authorize: () => {
          if (revoked) {
            throw new GatewayOperatorAccessDeniedError("grant-revoked");
          }
          return { grantId: "grant", signal, assertCurrent() {} };
        },
      },
    });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(registry, null, "default");
    try {
      const admit = (id: string, config: OpenClawConfig = {}) =>
        admitScheduledRequesterGrant(config, "main", { kind: "profile", profileId: id });
      expect((await admit(profileId))?.grant.owner).toBe(true);
      revoked = true;
      await expect(admit(profileId)).rejects.toMatchObject({ refusal: "requester-access-ended" });
      expect((await admit(owner.id))?.grant.owner).toBe(true);
      const identityScopes = { "other@example.test": ["operator.read" as const] };
      expect((await admit(owner.id, { gateway: { auth: { identityScopes } } }))?.grant.owner).toBe(
        true,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  });
});

const signedIn = { kind: "gateway" } as const;
const offline = "Gateway access policy is unavailable; retry the operation.";

it.each([
  ["earlier", undefined, "active", "runs"],
  ["earlier", undefined, "unavailable", "runs"],
  ["earlier", undefined, "withdrawn", "requester-access-ended"],
  ["earlier with a role", undefined, "active", "runs"],
  ["earlier with a role", undefined, "unavailable", "runs", offline],
  ["earlier with a role", undefined, "withdrawn", "requester-access-ended"],
  ["newer", signedIn, "active", "runs"],
  ["newer", signedIn, "withdrawn", "requester-access-ended"],
] as const)(
  "starts automations of a named owner by their current access: %s, %s, %s",
  async (age, accessSource, access, expected, turnExpected: string = expected) => {
    onTestFinished(clearRuntimeConfigSnapshot);
    await withOpenClawTestState({ scenario: "empty" }, async (state) => {
      const owner = ensureProfileForEmail("maya@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const registry = createEmptyPluginRegistry();
      registry.plugins.push(createPluginRecord({ id: "access" }));
      registry.gatewayAccessPolicies.push({
        pluginId: "access",
        source: "fixture",
        policy: {
          authorize: () => {
            if (access === "unavailable") {
              throw new Error("directory offline");
            }
            const signal =
              access === "withdrawn" ? AbortSignal.abort() : new AbortController().signal;
            return { grantId: "grant", signal, assertCurrent: () => signal.throwIfAborted() };
          },
        },
      });
      const previous = captureActivePluginRegistrySnapshot();
      stageActivePluginRegistry(registry, null, "default");
      try {
        const definition = {
          scopes: ["operator.admin" as const],
          agents: "*" as const,
          sessions: { others: "none" as const },
        };
        const roles = { default: "admin", definitions: { admin: definition } };
        const cfg: OpenClawConfig = age === "earlier with a role" ? { gateway: { roles } } : {};
        setRuntimeConfigSnapshot(cfg);
        const context = createContext([], () => cfg);
        context.cron = new CronService({
          storePath: state.path("cron", "jobs.json"),
          scheduler: createTestGatewayScheduler(),
          cronEnabled: false,
          defaultAgentId: "main",
          log: createNoopLogger(),
          enqueueSystemEvent() {},
          runIsolatedAgentJob: async () => ({ status: "ok" }),
        });
        const base = {
          schedule: { kind: "every", everyMs: 60_000 },
          ownerProfileId: owner.id,
          accessSource,
        } satisfies Partial<CronStoredJob>;
        const turn = scheduledTestJob({ ...base, payload: { kind: "agentTurn", message: "work" } });
        const occurrence = await admitScheduledOccurrence({
          cfg,
          job: turn,
          agentId: "main",
          trigger: "cron",
        });
        const cause = (error: unknown) => {
          const text = error instanceof Error ? error.message : String(error);
          return readOperatorRefusalCause(text) ?? text;
        };
        try {
          expect(
            await occurrence.admitRequester({ agentId: "main" }).then(() => "runs", cause),
          ).toBe(turnExpected);
          const minted = await occurrence.mint({
            cfg,
            agentId: "main",
            runId: "run-1",
            runSessionKey: RUN_KEY,
            toolsAllow: ["*"],
          });
          minted.release();
          expect(minted.result.status).toBe(turnExpected === "runs" ? "ready" : "fail");
        } finally {
          occurrence.release();
        }
        const command = scheduledTestJob({
          ...base,
          payload: { kind: "command", argv: [process.execPath, "--version"] },
        });
        expect(
          await runCronHostCommand(
            { job: command, deliveryAttemptFence: null },
            () => context,
          ).then(({ status }) => (status === "ok" ? "runs" : status), cause),
        ).toBe(expected);
      } finally {
        restoreActivePluginRegistrySnapshot(previous);
      }
    });
  },
);
