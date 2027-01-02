import { expectDefined } from "@openclaw/normalization-core";
import * as concurrency from "openclaw/plugin-sdk/concurrency-runtime";
import * as replyRuntime from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { loadTelegramNativePipelineFixture } from "../extensions/telegram/test-api.js";
import { resolveInboundMediaTitleObserver } from "../src/auto-reply/inbound-media-title.js";
import { tryDispatchAcpReplyHookCore } from "../src/auto-reply/reply/dispatch-acp-sdk.js";
import { createHookRunner } from "../src/plugins/hooks.js";

const { apiCalls, chat, createBot, from, harness, nextTelegramTestMessageId, photo } =
  await loadTelegramNativePipelineFixture();

afterEach(() => vi.unstubAllEnvs());

it.each(["prepared", "cancelled", "acp"])(
  "keeps Telegram media titles private through Gateway dispatch: %s",
  async (route) => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const controller = new AbortController();
    const { createRuntimeChannel } = await import("../src/plugins/runtime/runtime-channel.js");
    const dispatch = createRuntimeChannel().reply.dispatchReplyFromConfig;
    const gateway = vi.fn<typeof dispatch>((params) =>
      dispatch({
        ...params,
        replyOptions: { ...params.replyOptions, abortSignal: controller.signal },
      }),
    );
    const bot = await createBot(
      false,
      true,
      {
        commands: { native: false },
        channels: {
          telegram: {
            dmPolicy: "open",
            allowFrom: ["*"],
            streaming: { mode: "off" },
            autoTopicLabel: true,
            direct: { [String(chat.id)]: { autoTopicLabel: true } },
          },
        },
      },
      true,
      undefined,
      gateway,
    );
    using label = vi
      .spyOn(replyRuntime, "generateConversationLabel")
      .mockResolvedValue("Launch planning");
    using work = vi.spyOn(concurrency, "runInDetachedAsyncContext");
    using media = vi
      .spyOn(await import("../src/media-understanding/apply.runtime.js"), "applyMediaUnderstanding")
      .mockImplementation(async () => {
        if (route === "cancelled") {
          controller.abort();
        }
        return { extractedFileImages: [], titleSource: "A launch timeline" };
      });
    using directives = vi
      .spyOn(
        await import("../src/auto-reply/reply/get-reply-directives.js"),
        "resolveReplyDirectives",
      )
      .mockResolvedValue({ kind: "reply", reply: { text: "Reviewed" } });
    const acp = await import("../src/auto-reply/reply/dispatch-acp.runtime.js");
    using bypass = vi.spyOn(acp, "shouldBypassAcpDispatchForCommand").mockResolvedValue(false);
    using attempt = vi.spyOn(acp, "tryDispatchAcpReply").mockImplementation(async (params) => {
      params.onMediaTitleSource?.("ACP timeline");
      const queuedFinal = params.dispatcher.sendFinalReply({ text: "Reviewed" });
      return { handled: true, queuedFinal, counts: { tool: 0, block: 0, final: 1 } };
    });
    using hooks = vi.spyOn(
      await import("../src/plugins/hook-runner-global.js"),
      "getGlobalHookRunner",
    );
    if (route === "acp") {
      const runner = createHookRunner({
        plugins: [{ id: "acp", status: "loaded" }],
        hooks: [],
        typedHooks: [
          {
            hookName: "reply_dispatch",
            pluginId: "acp",
            source: "test",
            handler: tryDispatchAcpReplyHookCore,
          },
        ],
      });
      hooks.mockReturnValue(runner);
    }
    await bot.handleUpdate({
      update_id: 2700,
      message: {
        message_id: nextTelegramTestMessageId(),
        date: 1736380800,
        chat,
        from,
        message_thread_id: 99,
        is_topic_message: true,
        photo,
      },
    });
    expect(harness.saveRemoteMedia).toHaveBeenCalledOnce();
    expect(gateway).toHaveBeenCalledOnce();
    const request = expectDefined(gateway.mock.calls[0]?.[0], "Gateway dispatch");
    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(media).toHaveBeenCalledTimes(route === "acp" ? 0 : 1);
    expect(bypass).toHaveBeenCalledTimes(route === "acp" ? 1 : 0);
    expect(attempt).toHaveBeenCalledTimes(route === "acp" ? 1 : 0);
    expect(directives).toHaveBeenCalledTimes(route === "prepared" ? 1 : 0);
    attempt.mock.calls[0]?.[0].onMediaTitleSource?.("Stale ACP result");
    await Promise.all(work.mock.results.map((result) => result.value));
    const edits = apiCalls.mock.calls.filter(([method]) => method === "editForumTopic");
    if (route === "cancelled") {
      expect(label).not.toHaveBeenCalled();
      expect(edits).toEqual([]);
    } else {
      expect(apiCalls.mock.calls.filter(([method]) => method === "sendMessage")).toEqual([
        ["sendMessage", expect.objectContaining({ text: "Reviewed" })],
      ]);
      expect(label).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: route === "acp" ? "ACP timeline" : "A launch timeline",
        }),
      );
      expect(edits).toEqual([
        [
          "editForumTopic",
          expect.objectContaining({
            chat_id: chat.id,
            message_thread_id: 99,
            name: "Launch planning",
          }),
        ],
      ]);
    }
    expect(request.replyOptions).not.toHaveProperty("onMediaTitleSource");
    expect(resolveInboundMediaTitleObserver(request.ctx)).toBeUndefined();
  },
);
