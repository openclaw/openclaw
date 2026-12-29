import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runChannelInboundEvent } from "openclaw/plugin-sdk/channel-inbound";
import {
  addTestHook,
  createTestRegistry,
  initializeGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
  withPluginRuntimeRegistryScope,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resetInboundDedupe,
  type GetReplyOptions,
  type MsgContext,
} from "openclaw/plugin-sdk/reply-runtime";
import {
  registerSessionBindingAdapter,
  testing as bindingTesting,
} from "openclaw/plugin-sdk/session-binding-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { matrixPlugin } from "../../channel.js";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import { sendMessageMatrix } from "../send.js";
import { makeClient } from "../send.test-support.js";
import type { MatrixMonitorHandlerParams } from "./handler-types.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixTextMessageEvent,
} from "./handler.test-helpers.js";

function writeCodexHarnessFixturePlugin() {
  const dir = mkdtempSync(path.join(tmpdir(), "matrix-codex-harness-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "fixture-codex",
      activation: { onAgentHarnesses: ["codex"] },
      configSchema: { type: "object", properties: {} },
    }),
  );
  writeFileSync(
    path.join(dir, "index.js"),
    'module.exports = {\n  id: "fixture-codex",\n  register(api) {\n    api.registerAgentHarness({\n      id: "codex",\n      label: "Codex",\n      deliveryDefaults: { visibleReplies: "message_tool", groupedToolProgress: true },\n      supports: () => ({ supported: true, priority: 100 }),\n      runAttempt: async () => { throw new Error("not used"); },\n    });\n  },\n};',
  );
  return dir;
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  resetInboundDedupe();
  bindingTesting.resetSessionBindingAdaptersForTests();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

it.each([
  { hook: undefined, dm: true },
  { hook: undefined, dm: false },
  { hook: "message_sending", dm: true },
  { hook: "reply_payload_sending", dm: true },
] as const)(
  "groups verbose Matrix DM summaries through the explicit source-delivery policy (hook $hook, dm $dm)",
  async ({ hook, dm }) => {
    const grouped = dm && !hook;
    const state = await createOpenClawTestState({ label: "matrix-source-progress" });
    cleanup = () => state.cleanup();
    const harnessFixtureDir = writeCodexHarnessFixturePlugin();
    const cfg: OpenClawConfig = {
      session: { store: state.path("sessions.json") },
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          verboseDefault: "on",
          models: { "matrix/*": { agentRuntime: { id: "codex" } } },
        },
      },
      messages: { visibleReplies: "message_tool", groupChat: { visibleReplies: "message_tool" } },
      channels: {
        matrix: {
          groupPolicy: "open",
          rooms: { "*": { requireMention: false } },
          dm: { policy: "open", allowFrom: ["*"] },
        },
      },
      plugins: {
        enabled: true,
        allow: ["matrix", "fixture-codex"],
        load: { paths: [harnessFixtureDir] },
        entries: { matrix: { enabled: true }, "fixture-codex": { enabled: true } },
      },
    };
    installMatrixMonitorTestRuntime({ cfg, stateDir: state.stateDir });
    const registry = createTestRegistry([
      { pluginId: "matrix", plugin: matrixPlugin, source: "test", origin: "bundled" },
    ]);
    if (hook) {
      addTestHook({
        registry,
        pluginId: "fixture",
        hookName: hook,
        handler: async () => undefined,
      });
    }
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
    registerSessionBindingAdapter({
      channel: "matrix",
      accountId: "ops",
      listBySession: () => [],
      inspectByConversation: () => null,
      resolveByConversation: () => null,
      resolveByConversationAsync: async () => null,
      touch: () => {},
    });
    const messages = new Map<string, string>();
    const noticeEntered = Promise.withResolvers<void>();
    const allowNotice = Promise.withResolvers<void>();
    const kinds: string[] = [];
    const { client, sendMessage } = makeClient();
    const redacted: string[] = [];
    client.redactEvent = vi.fn(async (_room, id) => {
      const body = messages.get(id);
      if (body === undefined) {
        throw new Error("redaction did not reference an existing message");
      }
      redacted.push(body);
      messages.delete(id);
      return "$redaction";
    });
    let sequence = 0;
    sendMessage.mockImplementation(async (_room, content) => {
      const target = content["m.relates_to"]?.event_id;
      if (content["m.relates_to"]?.rel_type === "m.replace") {
        if (!messages.has(target)) {
          throw new Error("edit did not reference an existing message");
        }
        messages.set(target, content["m.new_content"].body);
        return "$edit";
      }
      if (
        grouped &&
        content.msgtype === "m.notice" &&
        messages.size === 2 &&
        content.body.includes("Bash")
      ) {
        noticeEntered.resolve();
        await allowNotice.promise;
      }
      kinds.push(content.msgtype);
      const id = "$event-" + ++sequence;
      messages.set(id, content.body);
      return id;
    });
    const resolver = vi.fn(async (_ctx: MsgContext, options?: GetReplyOptions) => {
      expect(options?.sourceReplyDeliveryMode).toBe("message_tool_only");
      expect(Boolean(options?.groupedToolProgress)).toBe(grouped);
      const status = async (id: string, outcome: "running" | "done" | "failed") =>
        options?.onToolResult?.({
          text: "Bash",
          channelData: {
            openclawToolProgressId: "tool:" + id,
            ...(options.groupedToolProgress
              ? { openclawToolActivity: { name: "bash", outcome } }
              : {}),
          },
        });
      for (const id of ["a", "b", "c"]) {
        const event = {
          name: "bash",
          kind: "tool",
          ...(grouped ? { suppressChannelProgress: true } : {}),
          toolCallId: id,
          itemId: "tool:" + id,
          phase: "start",
        };
        await Promise.all([
          options?.onItemEvent?.(event),
          options?.onToolStart?.(event),
          status(id, "running"),
        ]);
        await options?.onItemEvent?.({ ...event, phase: "end", status: "completed" });
        if (options?.groupedToolProgress && id !== "c") {
          await status(id, "done");
        }
      }
      if (grouped) {
        await vi.waitFor(() =>
          expect([...messages.values()]).toEqual([expect.stringContaining("× 3")]),
        );
        const authored = (text: string) =>
          sendMessageMatrix("room:!room:example.org", text, { client, cfg, accountId: "ops" });
        const preamble = (itemId: string, progressText: string) =>
          options?.onItemEvent?.({ kind: "preamble", phase: "end", itemId, progressText });
        await authored("I found the three records.");
        const failed = await options?.acquireSourceReplySendSlot?.();
        failed?.(false);
        await status("d", "running");
        await noticeEntered.promise;
        await preamble("queued", "Checking the totals.");
        await preamble("buffered", "The totals match.");
        let finalAdmitted = false;
        const sendFinal = async () => {
          const release = await options?.acquireSourceReplySendSlot?.();
          let accepted = false;
          try {
            finalAdmitted = true;
            await preamble("racing", "This should not follow the answer.");
            await options?.onToolStart?.({ name: "message", phase: "start" });
            await authored("Here is the final answer.");
            accepted = true;
            await options?.onObservedReplyDelivery?.();
          } finally {
            release?.(accepted);
          }
        };
        const final = sendFinal();
        await Promise.resolve();
        try {
          expect(finalAdmitted).toBe(false);
        } finally {
          allowNotice.resolve();
          await final;
        }
        await preamble("late", "This came in too late.");
        await status("c", "failed");
        await status("d", "done");
        await status("late-after-final", "done");
      }
      return { text: "Private runner final." };
    });
    const run: MatrixMonitorHandlerParams["core"]["channel"]["inbound"]["run"] = async (params) => {
      const adapter = params.adapter;
      return await withPluginRuntimeRegistryScope(registry, () =>
        runChannelInboundEvent({
          ...params,
          adapter: {
            ...adapter,
            resolveTurn: async (...args: Parameters<typeof adapter.resolveTurn>) => {
              const turn = await adapter.resolveTurn(...args);
              if (!("route" in turn) || "runDispatch" in turn || !turn.delivery.deliver) {
                throw new Error("Expected a routed Matrix turn with core-managed delivery");
              }
              return {
                ...turn,
                delivery: { ...turn.delivery, deliver: turn.delivery.deliver },
                replyResolver: resolver,
              };
            },
          },
        }),
      );
    };
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const { handler } = createMatrixHandlerTestHarness({
      cfg,
      runtime,
      client,
      streaming: "partial",
      blockStreamingEnabled: true,
      previewToolProgressEnabled: true,
      isDirectMessage: dm,
      groupPolicy: "open",
      roomsConfig: { "*": { requireMention: false } },
      runChannelInboundEvent: run,
    });
    await handler(
      "!room:example.org",
      createMatrixTextMessageEvent({ eventId: "$inbound", body: "Check both files." }),
    );

    expect(runtime.error).not.toHaveBeenCalled();
    expect(resolver).toHaveBeenCalledOnce();
    const visible = [...messages.values()];
    if (!grouped) {
      expect(visible).toEqual(["Bash", "Bash", "Bash"]);
      expect(redacted).toEqual(dm ? [] : [expect.stringContaining("Working")]);
    } else {
      expect(kinds).toEqual(["m.notice", "m.text", "m.notice", "m.text", "m.text", "m.text"]);
      expect(redacted).toEqual([]);
      const events = sendMessage.mock.calls.map(
        ([, content]) => content["m.new_content"] ?? content,
      );
      for (const event of events) {
        if (event.msgtype === "m.notice") {
          expect(event.body).toMatch(/^\u2003\u2003\p{Extended_Pictographic}/u);
          expect(event.formatted_body).toContain(
            `<span data-mx-color="#828a94">${event.body}</span>`,
          );
          expect(event["m.mentions"]).toEqual({});
        } else {
          expect(event.formatted_body ?? "").not.toContain("data-mx-color");
        }
      }
      expect(visible).toEqual([
        expect.stringMatching(/\p{Extended_Pictographic}.*Bash.*× 3 · 2 done · 1 failed/iu),
        "I found the three records.",
        expect.stringMatching(/Bash.*× 1 · 1 done/i),
        "Checking the totals.",
        "The totals match.",
        "Here is the final answer.",
      ]);
      const options = resolver.mock.calls[0]?.[1];
      const queued = options?.createQueuedToolProgress?.();
      if (!queued) {
        throw new Error("Missing queued tool progress after the original handler returned");
      }
      try {
        const render = (id: string, outcome: string) =>
          queued.render({
            text: "Bash",
            channelData: {
              openclawToolProgressId: "tool:" + id,
              openclawToolActivity: { name: "bash", outcome },
            },
          });
        expect(await render("a", "running")).toBe("delivered");
        expect(await render("b", "done")).toBe("delivered");
        const release = await queued.acquireSourceReplySendSlot();
        release(true);
        expect(await render("a", "done")).toBe("delivered");
        expect(await render("late", "done")).toBe("suppressed");
        expect([...messages.values()]).toEqual([
          ...visible,
          expect.stringMatching(/Bash.*× 2 · 2 done/),
        ]);
        expect(kinds.at(-1)).toBe("m.notice");
      } finally {
        queued.close();
      }
    }
  },
);
