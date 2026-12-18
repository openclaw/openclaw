import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { resolveTypingIntervalMs } from "../auto-reply/reply/typing.js";
import type { ChannelHeartbeatAdapter } from "../channels/plugins/types.adapters.js";
import { createTypingCallbacks, type TypingCallbacks } from "../channels/typing.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayLifecycleTypingParams } from "./server-instance-runtime.types.js";

const MAX_CONSECUTIVE_TYPING_FAILURES = 5;

type LifecycleTypingHolder = {
  isCurrent: (cfg: OpenClawConfig) => boolean;
  onStop?: () => void;
};

function notifyHolderStopped(holder: LifecycleTypingHolder) {
  try {
    holder.onStop?.();
  } catch {}
}

function isHolderCurrent(holder: LifecycleTypingHolder, cfg: OpenClawConfig) {
  try {
    return holder.isCurrent(cfg);
  } catch {
    return false;
  }
}

export function createLifecycleTypingManager(options: {
  isAvailable: () => boolean;
  getConfig: () => OpenClawConfig;
  resolveAdapter: (channel: string) => Promise<ChannelHeartbeatAdapter | undefined>;
  onError?: (error: unknown) => void;
}) {
  const active = new Map<
    string,
    { holders: Set<LifecycleTypingHolder>; stop: () => void; stopped: () => boolean }
  >();
  let closed = false;
  const lease = (key: string, holder: LifecycleTypingHolder) => {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const loop = active.get(key);
      if (!loop?.holders.delete(holder)) {
        return;
      }
      if (loop.holders.size === 0) {
        loop.stop();
      }
    };
  };
  return {
    start(params: GatewayLifecycleTypingParams): () => void {
      const holder: LifecycleTypingHolder = { isCurrent: params.isCurrent, onStop: params.onStop };
      if (closed) {
        notifyHolderStopped(holder);
        return () => {};
      }
      const key = params.key ?? params.runId;
      const existing = active.get(key);
      if (existing && !existing.stopped()) {
        existing.holders.add(holder);
        return lease(key, holder);
      }
      const holders = new Set<LifecycleTypingHolder>([holder]);
      let stopped = false;
      const controller = new AbortController();
      let callbacks: TypingCallbacks | undefined;
      const stop = () => {
        if (stopped) {
          return;
        }
        stopped = true;
        controller.abort();
        if (active.get(key)?.stop === stop) {
          active.delete(key);
        }
        const released = [...holders];
        holders.clear();
        callbacks?.onCleanup?.();
        for (const entry of released) {
          notifyHolderStopped(entry);
        }
      };
      const holdersCurrent = (cfg: OpenClawConfig) => {
        for (const entry of holders) {
          if (!isHolderCurrent(entry, cfg)) {
            holders.delete(entry);
            notifyHolderStopped(entry);
          }
        }
        return holders.size > 0;
      };
      const current = (cfg = options.getConfig()) =>
        !stopped && !closed && options.isAvailable() && holdersCurrent(cfg);
      active.set(key, { holders, stop, stopped: () => stopped });
      void (async () => {
        if (!current()) {
          stop();
          return;
        }
        const [adapter, { resolveAgentConfig }] = await Promise.all([
          options.resolveAdapter(params.channel),
          import("../agents/agent-scope-config.js"),
        ]);
        if (!current() || !adapter?.sendTypingGuarded) {
          stop();
          return;
        }
        const sendTypingGuarded = adapter.sendTypingGuarded;
        const typingEnabled = (cfg: OpenClawConfig) =>
          (params.agentId
            ? (resolveAgentConfig(cfg, params.agentId)?.typingMode ??
              cfg.agents?.defaults?.typingMode)
            : cfg.agents?.defaults?.typingMode) !== "never";
        const cfg = options.getConfig();
        if (!typingEnabled(cfg)) {
          stop();
          return;
        }
        const target = {
          cfg,
          to: params.to,
          accountId: params.accountId,
          threadId: params.threadId,
        };
        const assertPlatformSendAuthorized = () => {
          controller.signal.throwIfAborted();
          const currentConfig = options.getConfig();
          if (!current(currentConfig) || !typingEnabled(currentConfig)) {
            stop();
            controller.signal.throwIfAborted();
          }
        };
        let consecutiveFailures = 0;
        callbacks = createTypingCallbacks({
          keepaliveIntervalMs: resolveTypingIntervalMs(cfg.agents?.defaults?.typingIntervalSeconds),
          start: async () => {
            const currentConfig = options.getConfig();
            if (!current(currentConfig) || !typingEnabled(currentConfig)) {
              stop();
              return;
            }
            await sendTypingGuarded({
              ...target,
              cfg: currentConfig,
              signal: controller.signal,
              assertPlatformSendAuthorized,
            });
            consecutiveFailures = 0;
          },
          stop: async () => {
            stop();
            await adapter.clearTyping?.(target);
          },
          maxConsecutiveFailures: MAX_CONSECUTIVE_TYPING_FAILURES,
          maxDurationMs: resolveAgentTimeoutMs({ cfg }),
          onStartError: (error) => {
            if (stopped || controller.signal.aborted) {
              return;
            }
            consecutiveFailures += 1;
            if (consecutiveFailures < MAX_CONSECUTIVE_TYPING_FAILURES) {
              return;
            }
            stop();
            options.onError?.(error);
          },
          onStopError: options.onError,
        });
        await callbacks.onReplyStart();
      })().catch((error: unknown) => {
        if (stopped) {
          return;
        }
        stop();
        options.onError?.(error);
      });
      return lease(key, holder);
    },
    close() {
      closed = true;
      for (const { stop } of active.values()) {
        stop();
      }
    },
  };
}
