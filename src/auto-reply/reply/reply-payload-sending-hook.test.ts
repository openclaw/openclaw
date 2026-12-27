import { beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetVoicePause } from "../../voice/voice-core.js";
import { runReplyPayloadSendingHook } from "./reply-payload-sending-hook.js";

const cfg = {
  agents: {
    entries: { main: { voice: { mode: "voice", model: "ollama/clowy-lora:latest" } } },
  },
} as unknown as OpenClawConfig;

const baseParams = {
  payload: { text: "Der Dienst laeuft seit heute Morgen stabil." },
  kind: "final" as const,
  channel: "dashboard",
  sessionKey: "agent:main:voice-hook-test",
  runId: "run-1",
  context: {} as never,
};

describe("runReplyPayloadSendingHook – voice pass without plugins", () => {
  beforeEach(() => resetVoicePause());

  it("shapes the final reply even when no plugin is installed", async () => {
    const payload = await runReplyPayloadSendingHook(baseParams, undefined, {
      cfg,
      askModel: async () => "Laeuft stabil.",
    });
    expect(payload?.text).toBe("Laeuft stabil.");
  });

  it("leaves tool and block payloads alone", async () => {
    const payload = await runReplyPayloadSendingHook({ ...baseParams, kind: "block" }, undefined, {
      cfg,
      askModel: async () => "sollte nicht passieren",
    });
    expect(payload?.text).toBe(baseParams.payload.text);
  });

  it("keeps the original reply when the voice model fails", async () => {
    const payload = await runReplyPayloadSendingHook(baseParams, undefined, {
      cfg,
      askModel: async () => null,
    });
    expect(payload?.text).toBe(baseParams.payload.text);
  });
});

describe("runReplyPayloadSendingHook – voice pass and plugins together", () => {
  beforeEach(() => resetVoicePause());

  function runner(result: unknown) {
    return {
      hasHooks: () => true,
      runReplyPayloadSending: async (event: { payload: { text?: string } }) => {
        (runner as { seen?: unknown }).seen = event.payload.text;
        return result;
      },
    } as never;
  }

  it("hands the voice-shaped text to the plugin and keeps the plugin result", async () => {
    const fakeRunner = runner({ payload: { text: "PLUGIN" } });
    const payload = await runReplyPayloadSendingHook(baseParams, fakeRunner, {
      cfg,
      askModel: async () => "STIMME",
    });
    expect(payload?.text).toBe("PLUGIN");
    expect((runner as { seen?: unknown }).seen).toBe("STIMME");
  });

  it("honours a cancel from the plugin", async () => {
    const payload = await runReplyPayloadSendingHook(baseParams, runner({ cancel: true }), {
      cfg,
      askModel: async () => "STIMME",
    });
    expect(payload).toBeNull();
  });
});
