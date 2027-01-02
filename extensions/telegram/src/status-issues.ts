import { resolveChannelTransportAllowance } from "openclaw/plugin-sdk/channel-activity-runtime";
import type {
  ChannelAccountSnapshot,
  ChannelStatusIssue,
} from "openclaw/plugin-sdk/channel-contract";
import { formatCliCommand } from "openclaw/plugin-sdk/cli-runtime";
import {
  appendMatchMetadata,
  isRecord,
  readAccountStatusSnapshot,
  collectIssuesForEnabledAccounts,
} from "openclaw/plugin-sdk/status-helpers";
import { asFiniteNumber, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const TELEGRAM_CONNECT_GRACE_MS = 120_000;
const TELEGRAM_POLLING_STALE_TRANSPORT_MS = 30 * 60_000;

const TELEGRAM_ACCOUNT_STATUS_FIELDS = [
  "mode",
  "lastStartAt",
  "lastTransportActivityAt",
  "activeTransportRequest",
  "lifecycle",
  "lastConnectedAt",
  "lastDisconnect",
  "lastError",
  "allowUnmentionedGroups",
  "probe",
  "audit",
] as const;

type AddTelegramStatusIssue = (
  kind: ChannelStatusIssue["kind"],
  message: string,
  fix: string,
) => void;

function appendTelegramRuntimeError(message: string, lastError: unknown): string {
  const error = normalizeOptionalString(lastError);
  return error ? `${message}: ${error}` : message;
}

function readCanReadAllGroupMessages(probe: unknown): boolean | undefined {
  if (!isRecord(probe) || probe.ok !== true || !isRecord(probe.bot)) {
    return undefined;
  }
  const value = probe.bot.canReadAllGroupMessages;
  return typeof value === "boolean" ? value : undefined;
}

export function collectTelegramStatusIssues(
  accounts: ChannelAccountSnapshot[],
): ChannelStatusIssue[] {
  return collectIssuesForEnabledAccounts({
    accounts,
    readAccount: (entry) => readAccountStatusSnapshot(entry, TELEGRAM_ACCOUNT_STATUS_FIELDS),
    collectIssues: ({ account, accountId, issues }) => {
      if (account.configured !== true) {
        return;
      }
      const now = Date.now();
      const addIssue: AddTelegramStatusIssue = (kind, message, fix) => {
        issues.push({ channel: "telegram", accountId, kind, message, fix });
      };

      const mode = normalizeOptionalString(account.mode);
      const pollingAllowance =
        mode === "polling" &&
        account.lifecycle !== "blocked" &&
        account.lifecycle !== "stopped" &&
        resolveChannelTransportAllowance(account, {
          now,
          channelConnectGraceMs: TELEGRAM_CONNECT_GRACE_MS,
          staleEventThresholdMs: TELEGRAM_POLLING_STALE_TRANSPORT_MS,
        });
      if (
        account.running === true &&
        (mode === "webhook" || (mode === "polling" && !pollingAllowance))
      ) {
        const lastStartAt = asFiniteNumber(account.lastStartAt) ?? null;
        const fix =
          mode === "polling"
            ? `Run: ${formatCliCommand("openclaw channels status --probe")} (or restart the gateway). Check the bot token, proxy/network settings, and logs if it persists.`
            : `Run: ${formatCliCommand("openclaw channels status --probe")} (or restart the gateway). Check the webhook URL, secret, TLS/proxy reachability, and Telegram setWebhook logs if it persists.`;
        if (account.connected === false) {
          const lastConnectedAt = asFiniteNumber(account.lastConnectedAt);
          const previouslyConnected =
            lastConnectedAt != null && (lastStartAt == null || lastConnectedAt >= lastStartAt);
          const withinStartupGrace =
            lastStartAt != null &&
            (mode === "webhook" || !previouslyConnected) &&
            now - lastStartAt < TELEGRAM_CONNECT_GRACE_MS;
          if (!withinStartupGrace) {
            const message =
              mode === "webhook"
                ? "Telegram webhook listener is running but setWebhook has not completed since startup"
                : /isolated polling spool (?:backlog stalled|handler timed out)/.test(
                      normalizeOptionalString(account.lastError) ?? "",
                    )
                  ? "Telegram isolated polling spool backlog is stalled while Bot API polling is still succeeding"
                  : previouslyConnected
                    ? "Telegram polling is running but getUpdates has not recovered"
                    : "Telegram polling is running but has not completed a successful getUpdates call since startup";
            addIssue("runtime", appendTelegramRuntimeError(message, account.lastError), fix);
          }
        } else {
          const lastTransportActivityAt = asFiniteNumber(account.lastTransportActivityAt) ?? null;
          if (
            mode === "polling" &&
            account.connected === true &&
            lastTransportActivityAt != null &&
            (lastStartAt == null ||
              lastTransportActivityAt >= lastStartAt ||
              Math.max(0, now - lastStartAt) > TELEGRAM_POLLING_STALE_TRANSPORT_MS)
          ) {
            const ageMs = now - lastTransportActivityAt;
            if (ageMs > TELEGRAM_POLLING_STALE_TRANSPORT_MS) {
              addIssue(
                "runtime",
                appendTelegramRuntimeError(
                  `Telegram polling transport is stale (last successful getUpdates ${Math.max(0, Math.floor(ageMs / 60_000))}m ago)`,
                  account.lastError,
                ),
                fix,
              );
            }
          }
        }
      }

      if (account.allowUnmentionedGroups === true) {
        const canReadAllGroupMessages = readCanReadAllGroupMessages(account.probe);
        if (canReadAllGroupMessages === false) {
          addIssue(
            "config",
            "Config allows unmentioned group messages (requireMention=false), but Telegram privacy mode is on for this bot. Telegram withholds most messages in groups where the bot is not an admin.",
            "In BotFather run /setprivacy → Disable for this bot, or make it an admin in those groups. If messages still do not arrive, remove and re-add the bot.",
          );
        } else if (canReadAllGroupMessages === undefined) {
          addIssue(
            "config",
            "Config allows unmentioned group messages (requireMention=false), but OpenClaw could not check whether Telegram privacy mode is on for this bot.",
            `Run: ${formatCliCommand("openclaw channels status --probe")} to check. If privacy mode is on, disable it with /setprivacy in BotFather or make the bot a group admin.`,
          );
        }
      }

      const audit = account.audit;
      if (!isRecord(audit)) {
        return;
      }
      if (audit.hasWildcardUnmentionedGroups === true) {
        addIssue(
          "config",
          'Telegram groups config uses "*" with requireMention=false; membership checking is not possible without explicit group IDs.',
          "Add explicit numeric group ids under channels.telegram.groups (or per-account groups) to enable checking.",
        );
      }
      const unresolvedGroups = asFiniteNumber(audit.unresolvedGroups);
      if (unresolvedGroups && unresolvedGroups > 0) {
        addIssue(
          "config",
          `Some configured Telegram groups are not numeric IDs (unresolvedGroups=${unresolvedGroups}). Membership checks require numeric group IDs.`,
          "Use numeric chat IDs (e.g. -100...) as keys in channels.telegram.groups for requireMention=false groups.",
        );
      }
      for (const group of Array.isArray(audit.groups) ? audit.groups : []) {
        if (!isRecord(group)) {
          continue;
        }
        const chatId = normalizeOptionalString(group.chatId);
        if (!chatId || group.ok === true) {
          continue;
        }
        const status = normalizeOptionalString(group.status);
        const error = normalizeOptionalString(group.error);
        const baseMessage = `Group ${chatId} not reachable by bot.${status ? ` status=${status}` : ""}${error ? `: ${error}` : ""}`;
        addIssue(
          "runtime",
          appendMatchMetadata(baseMessage, {
            matchKey: normalizeOptionalString(group.matchKey),
            matchSource: normalizeOptionalString(group.matchSource),
          }),
          "Invite the bot to the group, then DM the bot once (/start) and restart the gateway.",
        );
      }
    },
  });
}
