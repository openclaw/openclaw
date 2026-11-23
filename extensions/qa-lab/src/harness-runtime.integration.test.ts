import { qaChannelPlugin, setQaChannelRuntime } from "@openclaw/qa-channel/api.js";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createQaRunnerRuntime } from "./harness-runtime.js";
import { startQaLabServer } from "./lab-server.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";

async function start(runtime?: ReturnType<typeof createQaRunnerRuntime>) {
  vi.stubEnv("OPENCLAW_ENABLE_PRIVATE_QA_CLI", "1");
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "qa-channel", plugin: qaChannelPlugin, source: "test" }]),
  );
  const lab = await startQaLabServer({ sendKickoffOnStart: false });
  if (runtime) {
    setQaChannelRuntime(runtime);
  }
  return {
    ...lab,
    send(text: string, timestamp?: number) {
      lab.state.addInboundMessage({
        accountId: "default",
        conversation: { kind: "direct", id: "alice" },
        senderId: "alice",
        text,
        timestamp,
      });
    },
    [Symbol.asyncDispose]: () => lab.stop(),
  };
}
afterEach(() => {
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it("dispatches a QA Channel inbound turn through the embedded runner", async () => {
  const runtime = createQaRunnerRuntime();
  vi.spyOn(runtime.channel.session, "readSessionUpdatedAtAsync").mockResolvedValue(60_000);
  const dispatch = vi.spyOn(runtime.channel.inbound, "dispatch");
  await using lab = await start(runtime);
  lab.send("ping", 180_000);
  await expect(
    lab.state.waitFor({
      kind: "message-text",
      direction: "outbound",
      textIncludes: "qa-echo: ping",
      // First ingress includes cold worker startup on loaded CI runners.
      timeoutMs: 30_000,
    }),
  ).resolves.toMatchObject({ direction: "outbound", text: "qa-echo: ping" });
  expect(dispatch.mock.calls[0]?.[0].ctxPayload.Body).toContain("[QA Channel alice +2m ");
});

it("marks and detects text-only errors across QA delivery paths", async () => {
  const failureText = "Text-only QA failure from the embedded runner.";
  const runtime = createQaRunnerRuntime();
  const dispatchFailure = async (
    params: Parameters<typeof runtime.channel.inbound.dispatch>[0],
  ) => {
    if (!("deliver" in params.delivery) || typeof params.delivery.deliver !== "function") {
      throw new Error("QA failure fixture requires core-managed delivery");
    }
    await params.delivery.deliver({ text: failureText, isError: true }, { kind: "final" });
    return {
      admission: params.admission ?? { kind: "dispatch" as const },
      dispatched: true,
      ctxPayload: params.ctxPayload,
      routeSessionKey: params.route.sessionKey,
      dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 1 } },
    };
  };
  runtime.channel.inbound.dispatch = dispatchFailure as typeof runtime.channel.inbound.dispatch;
  await using lab = await start(runtime);
  const transport = createQaChannelTransport(lab.state);
  let sent = false;
  await expect(
    transport.waitForCondition(
      () => {
        if (!sent) {
          sent = true;
          lab.send("trigger a text-only failure");
        }
        return undefined;
      },
      2_000,
      25,
    ),
  ).rejects.toThrow(failureText);
});
