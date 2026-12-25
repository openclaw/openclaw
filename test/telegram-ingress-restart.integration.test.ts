import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { loadTelegramNativePipelineFixture } from "../extensions/telegram/test-api.js";
import * as prepared from "../src/agents/prepared-model-runtime.js";
import { resetInboundDedupe } from "../src/auto-reply/reply/inbound-dedupe.js";
import { createChannelIngressQueue } from "../src/channels/message/ingress-queue.js";
import { resolveIngressRetryDelayMs } from "../src/channels/message/ingress-retry-policy.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { waitForAbortSignal } from "../src/infra/abort-signal.js";
import {
  captureSessionControllerStopCandidates,
  stopSession,
} from "../src/sessions/session-controller.stop.js";
import { awaitGateBeforeSettlement, createDeferred } from "./helpers/promise.js";

const {
  admitSpooledUpdates,
  apiCalls,
  chat,
  createBot,
  from,
  harness,
  nextTelegramTestMessageId,
  photo,
} = await loadTelegramNativePipelineFixture();

it.each(["text", "photo", "buffered"])(
  "replays %s once after a controller restart during Telegram preparation",
  async (kind) => {
    const cfg: OpenClawConfig = {
      commands: { native: false },
      messages: { inbound: { debounceMs: kind === "buffered" ? 50 : 0 } },
      channels: { telegram: { dmPolicy: "open", allowFrom: ["*"], streaming: { mode: "off" } } },
    };
    const bot = await createBot(false, true, cfg);
    const queue = createChannelIngressQueue({
      channelId: "telegram",
      accountId: "default",
      stateDir: harness.state.stateDir,
    });
    const message = {
      message_id: nextTelegramTestMessageId(),
      chat,
      from,
      date: 1736380800,
      ...(kind === "photo" ? { photo, caption: "Please review" } : { text: "Please review" }),
    };
    const update = { update_id: 7251, message };
    const loading = createDeferred<AbortSignal>();
    using lookup = vi.spyOn(prepared, "loadPublishedGatewayReplyDispatchRuntime");
    lookup.mockImplementationOnce(async ({ abortSignal }) => {
      const signal = expectDefined(abortSignal, "controller signal");
      loading.resolve(signal);
      await waitForAbortSignal(signal);
      signal.throwIfAborted();
      return undefined;
    });
    const first = admitSpooledUpdates(bot, [update]);
    const signal = await awaitGateBeforeSettlement(
      loading.promise,
      first,
      "Telegram dispatch ended before runtime preparation",
    );
    const { capture } = expectDefined(
      captureSessionControllerStopCandidates().find((candidate) =>
        candidate.capture.inputs.some((input) => input.abortSignal === signal),
      ),
      "preparing Telegram input",
    );
    const telegram = expectDefined(capture.inputs[0]?.sourceAdapter?.signal, "Telegram signal");
    const stopped = stopSession({ source: "restart", capture });
    expect(signal.reason).toMatchObject({ code: "OPENCLAW_RESTART_ABORT" });
    expect(telegram.aborted).toBe(false);
    await first;
    await stopped.settled;
    expect(harness.replySpy).not.toHaveBeenCalled();
    const pending = await queue.listPending();
    expect(pending).toMatchObject([{ attempts: 1, payload: { update } }]);
    const row = expectDefined(pending[0], "retryable Telegram update");
    const now = Date.now;
    const delay = resolveIngressRetryDelayMs(row);
    using clock = vi.spyOn(Date, "now");
    clock.mockImplementation(() => now() + delay);
    const adopted = vi.fn();
    harness.replySpy.mockImplementation(async (_ctx, opts) => {
      await expectDefined(opts?.turnAdoptionLifecycle, "replay lifecycle").onAdopted();
      adopted();
      return { text: "Reviewed" };
    });
    await admitSpooledUpdates(await createBot(false, true, cfg), []);
    await harness.settleUpdates();
    expect(adopted).toHaveBeenCalledOnce();
    const replies = () => apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
    await vi.waitFor(
      () => expect(replies()).toMatchObject([["sendMessage", { text: "Reviewed" }]]),
      { timeout: 10000 },
    );
    expect(await queue.listPending()).toEqual([]);
    resetInboundDedupe();
    await admitSpooledUpdates(await createBot(false, true, cfg), [{ ...update, update_id: 7252 }]);
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(replies()).toHaveLength(1);
  },
);
