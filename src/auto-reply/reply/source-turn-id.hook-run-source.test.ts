import { createHash } from "node:crypto";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
import { resetAdjustedParamsByToolCallIdForTests } from "../../agents/agent-tools.before-tool-call.state.js";
import { buildEmbeddedAgentHookContext } from "../../agents/embedded-agent-runner/run/agent-hook-context.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import type { PluginHookToolContext } from "../../plugins/types.js";
import {
  buildChannelSourceTurnId,
  copyChannelSourceTurnContext,
  readPluginHookRunSource,
  readChannelSourceTurnId,
  setChannelSourceTurnId,
  markChannelIngressSourceTurn,
  carryChannelIngressSourceTurn,
  setScheduledRunHookSource,
} from "./source-turn-id.js";

const sourceTurnId = buildChannelSourceTurnId({
  provider: "examplechat",
  accountId: "default",
  conversationId: "examplechat:7001",
  messageId: "814",
});

const channelSession = () => {
  const sessionCtx = { Provider: "examplechat" };
  setChannelSourceTurnId(sessionCtx, sourceTurnId);
  return markChannelIngressSourceTurn(sessionCtx, sourceTurnId);
};

const withHookKey = <T extends object>(run: T, hookIdempotencyKey: string | undefined) =>
  setScheduledRunHookSource(run, { trigger: "event", hookIdempotencyKey, job: { id: "job-1" } });
const withCronReceipt = <T extends object>(run: T, runningReceiptId: string | undefined) =>
  setScheduledRunHookSource(run, {
    trigger: "cron",
    job: { id: "job-1", state: { runningReceiptId } },
  });

afterEach(() => {
  resetGlobalHookRunner();
  resetAdjustedParamsByToolCallIdForTests();
});

const cronOccurrence = (receipt: string) =>
  `cron-occurrence:v1:job-1:${createHash("sha256").update(receipt).digest("hex")}`;
describe("plugin hook run source", () => {
  it("reads the source turn id and the hook and cron ids as plain copies", () => {
    const run = withHookKey({}, "req-201");
    carryChannelIngressSourceTurn(run, channelSession());

    const fields = readPluginHookRunSource(run);

    expect(fields).toEqual({ sourceTurnId, hookIdempotencyKey: "req-201" });
    expect(Object.getOwnPropertySymbols(fields)).toEqual([]);
    expect(readPluginHookRunSource({})).toEqual({});
  });

  it("never shows the existing source turn carrier, which a Gateway caller can choose", () => {
    const gatewayRun = {};
    setChannelSourceTurnId(gatewayRun, sourceTurnId);
    expect(readPluginHookRunSource(gatewayRun)).toEqual({});
    carryChannelIngressSourceTurn(gatewayRun, channelSession());
    expect(readPluginHookRunSource(gatewayRun)).toEqual({ sourceTurnId });
  });

  it("carries hook and cron ids across the source turn handoff", () => {
    const source = withCronReceipt({}, "r1");
    const target = {};

    copyChannelSourceTurnContext(target, source);

    expect(readPluginHookRunSource(target)).toEqual({
      cronOccurrenceId: cronOccurrence("r1"),
    });
    copyChannelSourceTurnContext(target, {});
    expect(readPluginHookRunSource(target)).toEqual({});
  });

  it("leaves no carrier when a run has no source id", () => {
    const run = withHookKey({}, undefined);
    expect(Object.getOwnPropertySymbols(run)).toEqual([]);
    expect(Object.getOwnPropertySymbols(withHookKey({}, "k"))).toHaveLength(1);
  });

  it("shows a channel run's hooks its source turn id without setting the existing carrier", () => {
    const runParams = carryChannelIngressSourceTurn({ runId: "run-a" }, channelSession());

    expect(readPluginHookRunSource(runParams)).toEqual({ sourceTurnId });
    expect(readChannelSourceTurnId(runParams)).toBeUndefined();
    const attempt = {};
    copyChannelSourceTurnContext(attempt, runParams);
    expect(readPluginHookRunSource(attempt)).toEqual({ sourceTurnId });
    expect(readPluginHookRunSource(carryChannelIngressSourceTurn({ runId: "run-b" }, {}))).toEqual(
      {},
    );
    const notIngress = { Provider: "examplechat" };
    setChannelSourceTurnId(notIngress, sourceTurnId);
    const queuedGateway = carryChannelIngressSourceTurn({ runId: "run-c" }, notIngress);
    expect(readPluginHookRunSource(queuedGateway)).toEqual({});
  });

  it("keeps a run's hook id when it also shows a source turn id", () => {
    const run = withHookKey({}, "req-201");

    expect(readPluginHookRunSource(carryChannelIngressSourceTurn(run, channelSession()))).toEqual({
      sourceTurnId,
      hookIdempotencyKey: "req-201",
    });
  });

  it("names one cron occurrence by job and run receipt", () => {
    const first = readPluginHookRunSource(withCronReceipt({}, "receipt-1"));
    const second = readPluginHookRunSource(withCronReceipt({}, "receipt-2"));
    expect(first).toEqual({ cronOccurrenceId: cronOccurrence("receipt-1") });
    expect(second.cronOccurrenceId).not.toBe(first.cronOccurrenceId);
    expect(readPluginHookRunSource(withCronReceipt({}, "receipt-1")).cronOccurrenceId).toContain(
      "job-1",
    );
    expect(first.cronOccurrenceId).not.toContain("receipt-1");
    expect(readPluginHookRunSource(withCronReceipt({}, undefined))).toEqual({});
    const hookRun = setScheduledRunHookSource(
      {},
      {
        trigger: "event",
        hookIdempotencyKey: "req-1",
        job: { id: "job-1", state: { runningReceiptId: "r" } },
      },
    );
    expect(readPluginHookRunSource(hookRun)).toEqual({ hookIdempotencyKey: "req-1" });
  });
});

describe("agent hook context", () => {
  const attempt = (stamp: (run: object) => void) => {
    const run = { runId: "run-a", sessionKey: "agent:main:main", sessionId: "session-a" };
    stamp(run);
    return run as Parameters<typeof buildEmbeddedAgentHookContext>[0];
  };

  it("shows the attempt's source turn to run hooks beside its runId", () => {
    const ctx = buildEmbeddedAgentHookContext(
      attempt((run) => carryChannelIngressSourceTurn(run, channelSession())),
      "main",
      undefined,
    );
    expect(ctx).toMatchObject({ runId: "run-a", sourceTurnId });
    const carrierOnly = buildEmbeddedAgentHookContext(
      attempt((run) => setChannelSourceTurnId(run, sourceTurnId)),
      "main",
      undefined,
    );
    expect(carrierOnly).not.toHaveProperty("sourceTurnId");

    const unstamped = buildEmbeddedAgentHookContext(
      attempt(() => {}),
      "main",
      undefined,
    );
    expect(unstamped.runId).toBe("run-a");
    expect(unstamped).not.toHaveProperty("sourceTurnId");
  });

  it("shows a Gateway hook run's and a cron run's source ids", () => {
    const hook = buildEmbeddedAgentHookContext(
      attempt((run) => withHookKey(run, "req-202")),
      "main",
      undefined,
    );
    const cron = buildEmbeddedAgentHookContext(
      attempt((run) => withCronReceipt(run, "r-9")),
      "main",
      undefined,
    );
    expect(hook).toMatchObject({ hookIdempotencyKey: "req-202" });
    expect(hook).not.toHaveProperty("cronOccurrenceId");
    expect(cron).toMatchObject({ cronOccurrenceId: cronOccurrence("r-9") });
    expect(cron).not.toHaveProperty("hookIdempotencyKey");
  });
});

describe("before_tool_call context", () => {
  async function observeToolContext(hookRunSource?: { sourceTurnId?: string }) {
    const seen: PluginHookToolContext[] = [];
    const registry = createEmptyPluginRegistry();
    addTestHook({
      registry,
      pluginId: "run-source-fixture",
      hookName: "before_tool_call",
      handler: (_event: unknown, ctx: PluginHookToolContext) => {
        seen.push(ctx);
        return undefined;
      },
    });
    initializeGlobalHookRunner(registry);
    const tool: AnyAgentTool = {
      name: "read_fixture",
      label: "Read fixture",
      description: "Synthetic tool for hook context",
      parameters: Type.Object({}),
      async execute() {
        return { content: [], details: {} };
      },
    };
    await wrapToolWithBeforeToolCallHook(
      tool,
      { runId: "run-a", ...(hookRunSource ? { hookRunSource } : {}) },
      { emitDiagnostics: false },
    ).execute("call-1", {});
    return seen;
  }

  it("copies the run source onto the tool hook context", async () => {
    const [stamped] = await observeToolContext({ sourceTurnId });
    expect(stamped).toMatchObject({ runId: "run-a", toolCallId: "call-1", sourceTurnId });

    const [unstamped] = await observeToolContext();
    expect(unstamped).toMatchObject({ runId: "run-a", toolCallId: "call-1" });
    expect(unstamped).not.toHaveProperty("sourceTurnId");
  });
});
