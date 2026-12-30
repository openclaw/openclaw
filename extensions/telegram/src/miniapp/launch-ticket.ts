import crypto from "node:crypto";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";

const LAUNCH_TICKET_TTL_MS = 5 * 60_000;
const LAUNCH_TICKET_LIMIT = 1000;

type LaunchTarget = {
  accountId: string;
  userId: string;
  portalId?: string;
};

export type TelegramMiniAppLaunchTickets = {
  issue: (params: LaunchTarget) => string;
  consume: (params: {
    ticket: string;
    accountId: string;
    userId: string;
  }) => boolean | { portalId: string; issuedAtMs: number };
};

export const telegramMiniAppIssuer = createPluginRuntimeStore<
  TelegramMiniAppLaunchTickets["issue"]
>({
  key: "telegram:miniapp:issue",
  errorMessage: "Telegram Mini App is not registered",
});

export function createTelegramMiniAppLaunchTickets(): TelegramMiniAppLaunchTickets {
  const tickets = new Map<string, LaunchTarget & { issuedAtMs: number }>();

  return {
    issue({ accountId, userId, portalId }) {
      pruneExpiredMiniAppEntries(tickets, (launch) => launch.issuedAtMs + LAUNCH_TICKET_TTL_MS);
      const ticket = crypto.randomBytes(32).toString("base64url");
      tickets.set(ticket, {
        accountId,
        userId,
        portalId,
        issuedAtMs: Date.now(),
      });
      pruneMapToMaxSize(tickets, LAUNCH_TICKET_LIMIT);
      return ticket;
    },
    consume({ ticket, accountId, userId }) {
      pruneExpiredMiniAppEntries(tickets, (launch) => launch.issuedAtMs + LAUNCH_TICKET_TTL_MS);
      const launch = tickets.get(ticket);
      if (!launch || launch.accountId !== accountId || launch.userId !== userId) {
        return false;
      }
      tickets.delete(ticket);
      return launch.portalId === undefined
        ? true
        : { portalId: launch.portalId, issuedAtMs: launch.issuedAtMs };
    },
  };
}

export function pruneExpiredMiniAppEntries<T>(
  entries: Map<string, T>,
  expiresAt: (value: T) => number,
): void {
  const now = Date.now();
  for (const [key, value] of entries) {
    if (expiresAt(value) <= now) {
      entries.delete(key);
    }
  }
}
