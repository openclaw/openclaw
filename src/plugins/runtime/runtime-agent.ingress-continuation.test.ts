import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createRuntimeEnv } from "../../test-utils/plugin-runtime-env.js";
import { withPluginRuntimePluginScope } from "./gateway-request-scope.js";
import { createRuntimeAgent } from "./runtime-agent.js";

const agentCommandFromGatewayIngress = vi.hoisted(() => vi.fn());
vi.mock("../../agents/agent-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-command.js")>()),
  agentCommandFromGatewayIngress,
}));

describe("plugin runtime ingress admission", () => {
  it("runs a bridge consult that arrives after its starting request ended", async () => {
    agentCommandFromGatewayIngress.mockImplementationOnce(() =>
      enqueueCommandInLane("session:meeting-consult", async () => ({
        payloads: [{ text: "391" }],
      })),
    );
    const parent = tryBeginGatewayRootWorkAdmission("googlemeet.join");
    assert(parent);
    const work = new AsyncWorkScope();
    const toolCall = createDeferred();
    // A realtime bridge opened by the request delivers its tool call after the request returned.
    const consult = parent.run(() =>
      work.run(() =>
        withPluginRuntimePluginScope({ pluginId: "google-meet" }, async () => {
          await toolCall.promise;
          return createRuntimeAgent().runCommandFromIngress(
            {
              agentId: "main",
              sessionKey: "agent:main:subagent:google-meet:m1",
              message: "q",
              allowModelOverride: false,
            },
            createRuntimeEnv(),
          );
        }),
      ),
    );
    parent.release();
    await work.drain();
    toolCall.resolve();
    await expect(consult).resolves.toEqual({ payloads: [{ text: "391" }] });
    await nextTurn();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("returns each completed answer's spoken text only to Discord batch voice", async (ctx) => {
    const payloads = [
      setReplyPayloadMetadata(
        { text: "Visible opening.", mediaUrl: null },
        { tts: { tagged: true, text: "Use the east trail." } },
      ),
      { text: "The visitor center closes at five.", mediaUrl: null },
      setReplyPayloadMetadata(
        { text: "", mediaUrl: null },
        { tts: { tagged: true, text: "Bring water." } },
      ),
    ];
    agentCommandFromGatewayIngress.mockResolvedValue({ payloads });
    ctx.onTestFinished(() => {
      agentCommandFromGatewayIngress.mockReset();
    });
    setRuntimeConfigSnapshot({
      channels: {
        discord: {
          voice: { mode: "stt-tts" },
          accounts: {
            plain: { voice: { mode: "stt-tts", tts: { modelOverrides: { allowText: false } } } },
            realtime: { voice: { mode: "agent-proxy" } },
          },
        },
      },
    });
    ctx.onTestFinished(clearRuntimeConfigSnapshot);
    const agent = createRuntimeAgent();
    const read = async (accountId: string, provider = "discord-voice") =>
      (
        await withPluginRuntimePluginScope({ pluginId: "discord" }, () =>
          agent.runCommandFromIngress(
            {
              message: "Which trail?",
              messageChannel: "discord",
              messageProvider: provider,
              accountId,
              deliver: false,
              allowModelOverride: false,
            },
            createRuntimeEnv(),
          ),
        )
      ).payloads.map((payload) => payload.text);
    expect(await read("default")).toEqual([
      "Use the east trail.",
      "The visitor center closes at five.",
      "Bring water.",
    ]);
    const visible = ["Visible opening.", "The visitor center closes at five.", ""];
    expect(await read("plain")).toEqual(visible);
    expect(await read("realtime")).toEqual(visible);
    expect(await read("default", "discord")).toEqual(visible);
    expect(payloads.map((payload) => payload.text)).toEqual(visible);
  });
});
