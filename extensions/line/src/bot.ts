import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveLineAccount } from "./accounts.js";
import { handleLineWebhookEvents } from "./bot-handlers.js";
import { createLineWebhookSpool } from "./webhook-spool.js";

interface LineBotOptions {
  accountId?: string;
  runtime: RuntimeEnv;
  config: OpenClawConfig;
  onMessage: Parameters<typeof handleLineWebhookEvents>[1]["processMessage"];
}

export function createLineBot(opts: LineBotOptions) {
  const { runtime, config: startupConfig } = opts;
  const resolveTurnConfig = createRuntimeConfigReader(startupConfig);
  // Credentials remain startup-prepared facts; media limits are read at transfer time.
  const account = resolveLineAccount({
    cfg: startupConfig,
    accountId: opts.accountId,
  });

  const groupHistories = new Map<string, HistoryEntry[]>();
  const spool = createLineWebhookSpool({
    accountId: account.accountId,
    runtime,
    deliver: async (events, _destination, control) => {
      const cfg = resolveTurnConfig();
      await handleLineWebhookEvents(events, {
        cfg,
        account,
        runtime,
        processMessage: opts.onMessage,
        ...(control.turnAdoptionLifecycle
          ? { turnAdoptionLifecycle: control.turnAdoptionLifecycle }
          : {}),
        ...(control.missingParts === undefined ? {} : { missingParts: control.missingParts }),
        groupHistories,
        historyLimit: resolvePromptHistoryLimit(
          account.config.historyLimit ?? cfg.messages?.groupChat?.historyLimit,
        ),
      });
    },
  });
  spool.start();

  return {
    handleWebhook: spool.accept,
    account,
    stop: spool.stop,
  };
}
