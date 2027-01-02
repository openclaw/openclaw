import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spyOnScaledBackoffSleep } from "../../../../test/helpers/backoff-sleep.js";
import * as handoff from "../../../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../../../auto-reply/reply/session-event-target.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { listSessionPendingInputs } from "../../../config/sessions/session-pending-input-history.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { bindPluginGatewayAccessPolicy } from "../../../plugins/gateway-access-policy-registration.js";
import { createOwnedTestInstance } from "../../../plugins/plugin-instance.test-support.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../../../plugins/status.test-helpers.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import * as execNotify from "../../bash-tools.exec-notify.js";
import { deliverSubagentResult } from "../result.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  addSubagentRunForTests,
  resetSubagentRegistryForTests,
} from "./subagent-registry.test-helpers.js";

let backoffSleep: ReturnType<typeof spyOnScaledBackoffSleep>;
beforeEach(() => {
  backoffSleep = spyOnScaledBackoffSleep();
});
afterEach(() => {
  backoffSleep.restore();
  clearRuntimeConfigSnapshot();
});

it("keeps a finished child's result owed while its requester's access policy is temporarily unavailable", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const requester = ensureProfileForEmail("result-requester@example.test");
    const instance = createOwnedTestInstance("result-policy");
    const grant = new AbortController();
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: "result-policy" }));
    registry.gatewayAccessPolicies.push({
      pluginId: "result-policy",
      source: "fixture",
      policy: bindPluginGatewayAccessPolicy(
        {
          authorize: () => ({
            signal: grant.signal,
            assertCurrent: () => grant.signal.throwIfAborted(),
          }),
        },
        instance,
      ),
    });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(registry, null, "default");
    using turns = vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation(() => ({
      id: "requester-turn",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    }));
    using admissions = vi.spyOn(execNotify, "captureOwedRequesterTarget");
    try {
      const chat = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
        parentSessionKey: null,
      });
      await addSubagentRunForTests({
        runId: "policy-outage-child",
        childSessionKey: "agent:main:subagent:policy-outage-child",
        childAgentId: "main",
        requesterSessionKey: chat.target.sessionKey,
        requesterAgentId: chat.target.agentId,
        requesterStorePath: chat.target.storePath,
        completionRequesterSessionId: chat.target.sessionId,
        requesterOperatorSource: { kind: "gateway", snapshot: chat.snapshot },
        startedAt: 1_000,
        endedAt: 2_000,
        outcome: { status: "ok" },
        expectsCompletionMessage: true,
        completion: { required: true, resultText: "canonical result" },
      });
      const run = subagentRuns.get("policy-outage-child")!;
      bindGatewayContextResolver(run, chat.context.resolveGatewayContext);

      instance.quiesce();
      const delivery = deliverSubagentResult(run);
      await vi.waitFor(() => expect(admissions.mock.settledResults.length).toBeGreaterThan(2), {
        timeout: 20_000,
      });
      expect(admissions.mock.settledResults.map(({ type }) => type)).not.toContain("fulfilled");
      expect(turns).not.toHaveBeenCalled();
      expect((await listSessionPendingInputs(chat.target)).items).toEqual([
        expect.objectContaining({ state: "queued" }),
      ]);

      instance.resume();
      await delivery;
      expect(turns).toHaveBeenCalledOnce();
      const [text, options] = turns.mock.calls[0]!;
      expect(text).toContain("canonical result");
      expect(
        options.expectedTarget && readSessionEventTargetOperatorAuthority(options.expectedTarget),
      ).toMatchObject({ profileId: requester.id });
    } finally {
      grant.abort();
      await resetSubagentRegistryForTests({ persist: false });
      await instance.dispose();
      rollbackStagedPluginRegistry(previous);
    }
  }));
