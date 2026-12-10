import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getSessionEntryAsync,
  loadTranscriptEvents,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signalApprovalNativeRuntime } from "./approval-handler.runtime.js";
import { signalPlugin } from "./channel.js";

const sendMocks = vi.hoisted(() => ({ sendTypingSignal: vi.fn(), sendMessageSignal: vi.fn() }));
// mock-isolation: Native approval delivery is observed through synthetic transport calls only.
vi.mock("./send.js", () => sendMocks);
const { transport } = signalApprovalNativeRuntime;
const to = "+15551230000";
const context = { baseUrl: "http://127.0.0.1:18080", account: "+15550001111" };
const manualText =
  "Exec approval required\nID: exec-1\n\nReply with: /approve exec-1 allow-once|deny";
const reactionHint = "React with:\n\n👍 Allow Once\n👎 Deny";
const reactionText = manualText.replace("Reply with:", `${reactionHint}\n\nReply with:`);
const dmSessionKey = "agent:main:main";
type SignalConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["signal"]>;

function prepare(
  cfg: OpenClawConfig | undefined,
  target: string,
  accountId?: string,
  bound = true,
) {
  return transport.prepareTarget({
    cfg,
    plannedTarget: { target: { to: target } },
    accountId,
    context: bound ? context : { baseUrl: context.baseUrl },
  } as never);
}

function deliver(
  cfg: OpenClawConfig,
  prepared: Awaited<ReturnType<typeof prepare>>,
  text = "approval",
  sessionKey = "agent:main:cron:nightly",
) {
  return transport.deliverPending({
    cfg,
    request: { id: "exec-1", request: { command: "echo hi", sessionKey } },
    preparedTarget: prepared!.target,
    pendingPayload: {
      manualFallbackPayload: { text },
      reactionPayload: {
        text: text === manualText ? reactionText : text,
        allowedDecisions: ["allow-once", "deny"],
        reactionBindings: [],
      },
    },
  } as never);
}

describe("Signal approval native runtime", () => {
  let state: OpenClawTestState;
  let storePath: string;
  const withStore = (cfg: OpenClawConfig): OpenClawConfig => ({
    ...cfg,
    session: { store: storePath },
  });
  const dmHistory = async () => {
    const scope = { agentId: "main", storePath, sessionKey: dmSessionKey };
    const entry = await getSessionEntryAsync(scope);
    const events = entry
      ? await loadTranscriptEvents({ ...scope, sessionId: entry.sessionId })
      : [];
    return events.flatMap((event) =>
      event && typeof event === "object" && "message" in event && event.message
        ? [event.message]
        : [],
    );
  };

  beforeEach(async () => {
    state = await createOpenClawTestState({ layout: "state-only", prefix: "signal-approvals-" });
    storePath = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "signal", source: "test", plugin: signalPlugin }]),
    );
    sendMocks.sendTypingSignal.mockReset().mockResolvedValue(true);
    sendMocks.sendMessageSignal.mockReset().mockResolvedValue({
      messageId: "1700000000000",
      timestamp: 1700000000000,
      receipt: {
        primaryPlatformMessageId: "1700000000000",
        platformMessageIds: ["1700000000000"],
        parts: [],
        sentAt: 1700000000000,
      },
    });
  });
  afterEach(async () => {
    resetPluginRuntimeStateForTest();
    await state.cleanup();
  });

  it.each<[SignalConfig, string, string | undefined, string]>([
    [{ allowFrom: [to], aliases: { me: to } }, "me", "default", "default"],
    [
      { defaultAccount: "work", accounts: { work: { aliases: { ops: to } } } },
      "ops",
      undefined,
      "work",
    ],
  ])(
    "resolves aliases for %s before delivering approval prompts",
    async (signal, alias, explicit, accountId) => {
      const cfg = withStore({ channels: { signal } });
      const prepared = await prepare(cfg, `signal:${alias}`, explicit);
      const options = { cfg, accountId, ...context };
      expect(prepared?.target).toMatchObject({ to, accountId, ...context });
      expect(await deliver(cfg, prepared)).toMatchObject({ to, conversationKey: to });
      expect(sendMocks.sendTypingSignal).toHaveBeenCalledWith(to, options);
      expect(sendMocks.sendMessageSignal).toHaveBeenCalledWith(
        to,
        "approval",
        expect.objectContaining({ accountId, ...context }),
      );
    },
  );

  it("only renders reaction hints when the Signal target author can be bound", async () => {
    const cfg = withStore({ channels: { signal: { allowFrom: [to] } } });
    await deliver(cfg, await prepare(undefined, to, "default", false), manualText);
    expect(sendMocks.sendMessageSignal).toHaveBeenLastCalledWith(
      to,
      expect.not.stringContaining("React with:"),
      expect.any(Object),
    );
    await deliver(cfg, await prepare(undefined, to, "default"), manualText);
    expect(sendMocks.sendMessageSignal).toHaveBeenLastCalledWith(
      to,
      expect.stringContaining(reactionHint),
      expect.any(Object),
    );
  });

  it("adds a prompt for another conversation's approval to the approver chat once", async () => {
    const cfg = withStore({ channels: { signal: { allowFrom: [to] } } });
    await deliver(cfg, await prepare(cfg, to, "default", false), manualText);
    expect(await dmHistory()).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: manualText }],
      }),
    ]);
  });

  it("leaves a prompt in the requesting chat to that chat's own turn", async () => {
    const cfg = withStore({ channels: { signal: { allowFrom: [to] } } });
    await deliver(cfg, await prepare(cfg, to, "default", false), manualText, dmSessionKey);
    expect(sendMocks.sendMessageSignal).toHaveBeenCalledOnce();
    expect(await dmHistory()).toEqual([]);
  });
});
