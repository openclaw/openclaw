import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord, uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { waitForLiveQaChannelAccount } from "../shared/live-channel-status.js";

type TelegramGatewayClient = {
  call: (method: string, params?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
};

const TELEGRAM_GROUP_ROLES = [
  "creator",
  "administrator",
  "member",
  "restricted",
  "left",
  "kicked",
] as const;

async function readTelegramBotApi(url: string, body: Record<string, string>) {
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url,
      policy: { allowPrivateNetwork: true },
      auditContext: "qa-lab-telegram-group-access",
      capture: false,
      timeoutMs: resolveTimeoutMs("plugin.qa-lab.telegram.group-access", 10_000),
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    });
    try {
      const reply: unknown = await response.json();
      return isRecord(reply) && isRecord(reply.result) ? reply.result : undefined;
    } finally {
      await release();
    }
  } catch {
    return undefined;
  }
}

export async function describeTelegramBotGroupAccess(params: {
  apiRoot: string;
  botId: string;
  groupId: string;
  token: string;
}): Promise<string> {
  const api = `${params.apiRoot}/bot${params.token}`;
  const [bot, member] = await Promise.all([
    readTelegramBotApi(`${api}/getMe`, {}),
    readTelegramBotApi(`${api}/getChatMember`, {
      chat_id: params.groupId,
      user_id: params.botId,
    }),
  ]);
  const readsAll = bot?.can_read_all_group_messages;
  const role = TELEGRAM_GROUP_ROLES.find((candidate) => candidate === member?.status);
  const privacy = readsAll === true ? "off" : readsAll === false ? "on" : "unavailable";
  const access = `primary group bot access=[privacy mode=${privacy}, role=${role ?? "unavailable"}]`;
  if (role === "left" || role === "kicked") {
    return `${access}; this bot is not in the primary group; ask the credential pool owner to add it back`;
  }
  if (readsAll === false && role !== "administrator" && role !== "creator") {
    return `${access}; Telegram may withhold plain mentions in this group; ask the credential pool owner to turn the bot's privacy mode off, then re-add the bot if mentions still do not arrive`;
  }
  return access;
}

export function buildTelegramQaConfig(params: {
  apiRoot?: string;
  additionalTesterUserIds?: string[];
  forumGroupId?: string;
  groupId: string;
  sutAccountId: string;
  sutToken: string;
  testerUserId: string;
}): OpenClawConfig {
  const testerUserIds = [params.testerUserId, ...(params.additionalTesterUserIds ?? [])];
  return {
    agents: {
      defaults: {
        models: {
          "openai/gpt-5.6-luna": {
            agentRuntime: { id: "openclaw" },
          },
        },
        skipBootstrap: true,
      },
    },
    plugins: {
      allow: ["telegram"],
      entries: {
        telegram: { enabled: true },
      },
    },
    messages: {
      groupChat: {
        visibleReplies: "automatic",
      },
    },
    channels: {
      telegram: {
        enabled: true,
        defaultAccount: params.sutAccountId,
        accounts: {
          [params.sutAccountId]: {
            enabled: true,
            botToken: params.sutToken,
            ...(params.apiRoot ? { apiRoot: params.apiRoot } : {}),
            dmPolicy: "allowlist",
            allowFrom: testerUserIds,
            groups: Object.fromEntries(
              uniqueStrings([
                params.groupId,
                ...(params.forumGroupId ? [params.forumGroupId] : []),
              ]).map((groupId) => [
                groupId,
                {
                  groupPolicy: "allowlist",
                  allowFrom: testerUserIds,
                  requireMention: true,
                },
              ]),
            ),
          },
        },
      },
    },
  };
}

function resolveTelegramQaReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env) {
  return (
    parseStrictPositiveInteger(env.OPENCLAW_QA_TRANSPORT_READY_TIMEOUT_MS) ??
    resolveTimeoutMs("plugin.qa-lab.telegram.channel-ready", 45_000)
  );
}

export async function waitForTelegramChannelRunning(
  gateway: TelegramGatewayClient,
  accountId: string,
  options?: { env?: NodeJS.ProcessEnv; pollMs?: number; timeoutMs?: number },
) {
  await waitForLiveQaChannelAccount({
    gateway,
    channel: "telegram",
    accountId,
    timeoutMs: options?.timeoutMs ?? resolveTelegramQaReadyTimeoutMs(options?.env),
    pollMs: options?.pollMs ?? 500,
    isReady: (status) =>
      Boolean(status.running && status.connected === true && status.restartPending !== true),
    describeTimeout: (lastStatus, lastProbeError) => {
      const details = lastStatus
        ? `; last status: ${JSON.stringify(lastStatus)}`
        : lastProbeError
          ? `; last check error: ${lastProbeError}`
          : "";
      return `telegram account "${accountId}" did not become ready${details}`;
    },
  });
}
