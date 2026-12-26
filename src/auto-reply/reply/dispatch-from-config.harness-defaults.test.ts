import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { resolveVisibleRepliesPolicy } from "./dispatch-from-config.harness-defaults.js";
import { finalizeInboundContext } from "./inbound-context.js";

describe("resolveVisibleRepliesPolicy", () => {
  const cfg = {
    agents: {
      defaults: {
        model: {
          primary: "openai-codex/gpt-5.4",
        },
      },
    },
  } as OpenClawConfig;

  const ctx = finalizeInboundContext({
    Body: "hello",
    From: "telegram:123456",
    To: "telegram:123456",
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
  });

  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      deliveryDefaults: { visibleReplies: "message_tool" },
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: vi.fn(async () => ({}) as never),
    });
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("applies harness visibleReplies defaults for non-ACP sessions", async () => {
    const policy = await resolveVisibleRepliesPolicy({
      cfg,
      chatType: "direct",
      ctx,
      sessionAgentId: "main",
      sessionKey: "agent:main:telegram:direct:user-1",
    });

    expect(policy.configuredVisibleReplies).toBeUndefined();
    expect(policy.harnessDefaultVisibleReplies).toBe("message_tool");
  });

  it("skips harness visibleReplies defaults for ACP session keys", async () => {
    const policy = await resolveVisibleRepliesPolicy({
      cfg,
      chatType: "direct",
      ctx,
      sessionAgentId: "main",
      sessionKey: "agent:main:acp:test-session",
    });

    expect(policy.configuredVisibleReplies).toBeUndefined();
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });

  it("skips harness visibleReplies defaults for sessions with ACP metadata", async () => {
    const entry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: 1,
      acp: {
        backend: "acpx",
        agent: "main",
        runtimeSessionName: "runtime:test",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    };

    const policy = await resolveVisibleRepliesPolicy({
      cfg,
      chatType: "direct",
      ctx,
      entry,
      sessionAgentId: "main",
      sessionKey: "agent:main:telegram:direct:bound-1",
    });

    expect(policy.configuredVisibleReplies).toBeUndefined();
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });

  it("skips harness visibleReplies defaults when dispatchKind is acp without entry.acp", async () => {
    const entry: SessionEntry = {
      sessionId: "session-split-1",
      updatedAt: 1,
    };

    const policy = await resolveVisibleRepliesPolicy({
      cfg,
      chatType: "direct",
      ctx,
      dispatchKind: "acp",
      entry,
      sessionAgentId: "main",
      sessionKey: "agent:main:telegram:direct:bound-split-1",
    });

    expect(policy.configuredVisibleReplies).toBeUndefined();
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });

  it("still respects explicit messages.visibleReplies for ACP sessions", async () => {
    const policy = await resolveVisibleRepliesPolicy({
      cfg: {
        ...cfg,
        messages: { visibleReplies: "message_tool" },
      },
      chatType: "direct",
      ctx,
      sessionAgentId: "main",
      sessionKey: "agent:main:acp:test-session",
    });

    expect(policy.configuredVisibleReplies).toBe("message_tool");
    expect(policy.harnessDefaultVisibleReplies).toBeUndefined();
  });
});
