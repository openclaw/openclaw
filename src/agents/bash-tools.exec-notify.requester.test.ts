import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it } from "vitest";
import { resolveRuntimePolicySessionKey } from "../auto-reply/reply/runtime-policy-session-key.js";
import { buildSessionEventContext } from "../auto-reply/reply/session-event-context.js";
import {
  combineSessionEventTargetsForHost,
  readSessionEventTargetCommandOwner,
} from "../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { prepareExecExitNotification } from "./bash-tools.exec-notify.js";
import { resolvePreparedSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

it.each([
  ["456", true],
  ["789", false],
] as const)(
  "retains requester %s's owner authority for its completion: %s",
  async (senderId, owner) => {
    await withOpenClawTestState({ label: "exec-live-owner" }, async (state) => {
      const sessionKey = "agent:main:exec-owner";
      setRuntimeConfigSnapshot({
        agents: { entries: { main: {} } },
        channels: { telegram: {} },
        commands: { ownerAllowFrom: ["456"] },
      });
      openOpenClawStateDatabase({ env: state.env });
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      writeSessionEntry(database, sessionKey, {
        sessionId: "exec-owner",
        updatedAt: Date.now(),
        permissionMode: "full",
      });
      const process = createProcessSessionFixture({ id: "exec-owner", backgrounded: true });
      Object.assign(process, {
        agentId: "main",
        sessionKey,
        notifyOnExit: true,
      });
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          requesterOrigin: { sessionKey, messageProvider: "telegram", senderId },
        },
        () => prepareExecExitNotification(process, false, false),
      );
      const target = expectDefined(process.notifySessionTarget, "exec completion destination");
      expect(readSessionEventTargetCommandOwner(target)?.requester.senderId).toBe(
        owner ? senderId : undefined,
      );
    });
  },
);

it.each(["main", "global"] as const)(
  "preserves an ordinary pinned DM wake routed to %s",
  async (destination) => {
    await withOpenClawTestState({ label: "exec-dm-report" }, async (state) => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      openOpenClawStateDatabase({ env: state.env });
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const sessionKey = destination === "main" ? "agent:main:main" : "global";
      writeSessionEntry(database, sessionKey, { sessionId: "routed", updatedAt: Date.now() });
      const process = createProcessSessionFixture({ id: "routed", backgrounded: true });
      Object.assign(process, {
        agentId: "main",
        sessionKey: "agent:main:telegram:work:direct:123",
        notifyOnExit: true,
        eventRouting: {
          allowFrom: ["123"],
          dmScope: "main",
          sessionScope: destination === "global" ? "global" : undefined,
        },
      });
      await prepareExecExitNotification(process, false, false, undefined, true);
      expect(process.notifySessionTarget?.sessionKey).toBe(sessionKey);
      expect(process.notifySessionTarget?.deliver).toBeUndefined();
      expect(process.execDelivery).toBeUndefined();
    });
  },
);

it("retains the producing DM policy key for threaded exec continuations", async () => {
  await withOpenClawTestState({ label: "exec-policy-key" }, async (state) => {
    const sessionKey = "agent:main:main";
    const policyKey = "agent:main:slack:default:direct:u123";
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {} },
        defaults: { sandbox: { mode: "non-main", scope: "agent" } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    openOpenClawStateDatabase({ env: state.env });
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    writeSessionEntry(database, sessionKey, {
      sessionId: "exec-policy-key",
      updatedAt: Date.now(),
      chatType: "direct",
      delivery: {
        kind: "external",
        route: { channel: "slack", target: { to: "user:U123" } },
        context: { channel: "slack", to: "user:U123", accountId: "default" },
        origin: { provider: "slack", to: "user:U123", surface: "slack" },
      },
    });
    const process = createProcessSessionFixture({
      id: "exec-policy-key",
      backgrounded: true,
    });
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      notifyOnExit: true,
    });
    await prepareExecExitNotification(process, false, false, policyKey);
    const target = expectDefined(process.notifySessionTarget, "exec completion destination");
    const ctx = buildSessionEventContext({
      cfg,
      agentId: "main",
      sessionKey,
      text: "Exec finished",
      options: { source: "exec" },
      occurrenceId: "exec-policy-key",
      deliveryContext: {
        channel: "slack",
        to: "user:U123",
        accountId: "default",
        threadId: "123.456",
      },
      target,
      assertCurrent() {},
    });
    expect(ctx.ChatType).toBeUndefined();
    expect(ctx.RuntimePolicySessionKey).toBe(policyKey);
    const resolved = resolveRuntimePolicySessionKey({ cfg, ctx, sessionKey });
    expect(resolved).toBe(policyKey);
    expect(
      resolvePreparedSandboxRuntimeStatus({
        cfg,
        sessionKey: resolved,
        preparedSessionEntry: null,
      }).sandboxed,
    ).toBe(true);
    await prepareExecExitNotification(
      process,
      false,
      false,
      "agent:main:slack:default:direct:u456",
    );
    const other = expectDefined(process.notifySessionTarget, "second exec destination");
    expect(() => combineSessionEventTargetsForHost([target, other])).toThrow(
      "different captured destinations",
    );
  });
});
