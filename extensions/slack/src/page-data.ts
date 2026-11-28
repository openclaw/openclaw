import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type { SlackAdminAccount, SlackAdminChannel, SlackAdminUser } from "./admin.js";

export type { SlackAdminAccount, SlackAdminChannel, SlackAdminUser };

export type SlackOverview = { defaultAccountId: string; accounts: SlackAdminAccount[] };

export type SlackAccountStatus = {
  accountId: string;
  running?: boolean;
  connected?: boolean;
  lastError?: string | null;
  lastConnectedAt?: number | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  probe?: {
    ok?: boolean;
    error?: string;
    bot?: { id?: string; name?: string };
    user?: { id?: string; name?: string };
    team?: { id?: string; name?: string };
  };
};

export type SlackPairingRequest = {
  requestId: string;
  accountId: string;
  senderId: string;
  senderLabel: string;
  createdAt: string;
  expiresAt: string;
};

export type SlackPageState = {
  host: ControlUiHost;
  signal: AbortSignal;
  overview: SlackOverview;
  status: ReadonlyMap<string, SlackAccountStatus>;
  pairing: readonly SlackPairingRequest[];
  accountId: string;
  /** Switch to another section of the page. */
  show: (tab: string) => void;
  /** Reload overview and status; probing asks Slack who the tokens belong to. */
  reload: (options?: { probe?: boolean }) => Promise<void>;
};

export function selectedAccount(state: SlackPageState): SlackAdminAccount | undefined {
  return state.overview.accounts.find((account) => account.accountId === state.accountId);
}

export async function loadSlackStatus(host: ControlUiHost, probe: boolean) {
  const result = await host.request<{ channelAccounts?: Record<string, SlackAccountStatus[]> }>(
    "channels.status",
    { channel: "slack", probe },
  );
  return new Map((result.channelAccounts?.slack ?? []).map((entry) => [entry.accountId, entry]));
}

/** Merge one object into config at `path`; the config owner validates and applies it. */
export async function patchSlackConfig(
  host: ControlUiHost,
  path: readonly string[],
  value: Record<string, unknown>,
  note: string,
) {
  const { hash } = await host.request<{ hash?: string }>("config.get", {});
  let patch: Record<string, unknown> = value;
  for (const key of path.toReversed()) {
    patch = { [key]: patch };
  }
  await host.request("config.patch", {
    raw: JSON.stringify(patch),
    ...(hash ? { baseHash: hash } : {}),
    note,
  });
}

export async function lookupSlackUsers(host: ControlUiHost, accountId: string, userIds: string[]) {
  if (!userIds.length) {
    return new Map<string, SlackAdminUser>();
  }
  const result = await host.request<{ users: SlackAdminUser[] }>("slack.admin.users", {
    accountId,
    userIds,
  });
  return new Map(result.users.map((user) => [user.id, user]));
}

export function slackUserLabel(user: SlackAdminUser | undefined, fallback: string): string {
  if (!user) {
    return fallback;
  }
  const name = user.displayName || user.realName || user.name;
  return name === user.name ? `@${name}` : `${name} (@${user.name})`;
}

export async function loadSlackPairing(host: ControlUiHost) {
  try {
    const result = await host.request<{ requests: SlackPairingRequest[] }>(
      "channels.pairing.list",
      {
        channel: "slack",
      },
    );
    return result.requests;
  } catch {
    // Pairing is optional context on this page; its own section reports failures.
    return [];
  }
}

export async function lookupSlackChannels(
  host: ControlUiHost,
  accountId: string,
  request: { channelIds: string[] } | { query: string },
) {
  return await host.request<{ channels: SlackAdminChannel[]; truncated: boolean }>(
    "slack.admin.channels",
    { accountId, ...request },
  );
}
