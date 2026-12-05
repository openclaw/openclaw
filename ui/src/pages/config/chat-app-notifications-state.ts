import type { ChannelsStatusResult } from "../../../../packages/gateway-protocol/src/schema/channels.ts";
import type {
  NotificationSessionScope,
  WebPushDetailLevel,
} from "../../../../packages/gateway-protocol/src/schema/push.ts";
import {
  GATEWAY_OWNER_PROFILE_ID,
  type UsersChannelIdentityResult,
  type UsersPrefsGetResult,
} from "../../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { formatUiError } from "../../lib/format-error.ts";

/** Preference key the Gateway reads for chat app notification settings. */
const CHAT_APP_NOTIFICATIONS_KEY = "notifications.channels.v1";

export const CHAT_APP_CATEGORIES = [
  "approvalRequested",
  "agentQuestion",
  "humanMentioned",
  "agentFinished",
  "scheduledTaskFailed",
  "accountSecurity",
] as const;
type ChatAppCategory = (typeof CHAT_APP_CATEGORIES)[number];

export type ChatAppAccount = {
  channelId: string;
  accountId: string;
  senderId: string;
  channelLabel: string;
  /** Why the Gateway cannot deliver notifications to this account, when it knows. */
  unreachable?: string;
};

export type ChatAppAccountSettings = {
  enabled?: boolean;
  categories?: Partial<Record<ChatAppCategory, boolean>>;
  detailLevel?: WebPushDetailLevel;
  sessionScope?: NotificationSessionScope;
};

type StoredSettings = {
  accounts?: Record<string, ChatAppAccountSettings>;
  linkPromptDismissed?: boolean;
};

/** Must match the Gateway's per-account key. */
export function chatAppAccountKey(
  account: Pick<ChatAppAccount, "channelId" | "accountId" | "senderId">,
) {
  return JSON.stringify([account.channelId, account.accountId, account.senderId]);
}

/** First concrete DM allowlist entry, offered to an admin who has no linked accounts. */
function firstAllowlistEntry(status: ChannelsStatusResult): ChatAppAccount | null {
  for (const channelId of status.channelOrder) {
    for (const account of status.channelAccounts[channelId] ?? []) {
      for (const entry of account.allowFrom ?? []) {
        const trimmed = entry.trim();
        const senderId = trimmed.startsWith(`${channelId}:`)
          ? trimmed.slice(channelId.length + 1)
          : trimmed;
        if (senderId && senderId !== "*") {
          return {
            channelId,
            accountId: account.accountId,
            senderId,
            channelLabel: status.channelLabels[channelId] ?? channelId,
          };
        }
      }
    }
  }
  return null;
}

export class ChatAppNotificationsState {
  accounts: ChatAppAccount[] = [];
  settings: StoredSettings = {};
  prompt: ChatAppAccount | null = null;
  available = false;
  loading = false;
  busy = false;
  error: string | null = null;
  private client: GatewayBrowserClient | null = null;
  private profileId: string | null = null;
  private connectionId: string | null = null;
  private admin = false;
  private generation = 0;
  constructor(readonly publish: () => void) {}

  sync(snapshot: ApplicationGatewaySnapshot) {
    const profileId = snapshot.selfUser?.id ?? null;
    const connectionId = snapshot.hello?.server?.connId ?? null;
    const auth = snapshot.hello?.auth ?? null;
    // The shared owner profile cannot own channel links; people sign in with their own profile.
    // Listing linked accounts starts with channels.status, which needs operator.read.
    const available =
      snapshot.phase === "connected" &&
      Boolean(profileId) &&
      profileId !== GATEWAY_OWNER_PROFILE_ID &&
      hasOperatorReadAccess(auth);
    if (
      this.client === snapshot.client &&
      this.profileId === profileId &&
      this.connectionId === connectionId &&
      this.available === available
    ) {
      return;
    }
    this.generation++;
    this.client = snapshot.client;
    this.profileId = profileId;
    this.connectionId = connectionId;
    this.available = available;
    this.admin = hasOperatorAdminAccess(auth);
    this.accounts = [];
    this.settings = {};
    this.prompt = null;
    this.error = null;
    this.loading = false;
    this.busy = false;
    if (available) {
      void this.load();
    }
    this.publish();
  }

  dispose() {
    this.generation++;
    this.client = null;
    this.available = false;
  }

  settingsFor(account: ChatAppAccount): ChatAppAccountSettings {
    const accounts = this.settings.accounts;
    const key = chatAppAccountKey(account);
    return accounts && Object.hasOwn(accounts, key) ? (accounts[key] ?? {}) : {};
  }

  async load() {
    const client = this.client;
    const generation = this.generation;
    if (!client || !this.available) {
      return;
    }
    this.loading = true;
    this.publish();
    try {
      const status = await client.request<ChannelsStatusResult>("channels.status", {});
      const linked = await Promise.all(
        status.channelOrder.map(async (channelId) => {
          const result = await client.request<UsersChannelIdentityResult>("users.channelIdentity", {
            action: "status",
            channelId,
          });
          return (result.accounts ?? []).flatMap((account) =>
            account.senderIds.map((senderId) => {
              const unreachable = account.unreachable?.find(
                (entry) => entry.senderId === senderId,
              )?.reason;
              return {
                channelId,
                accountId: account.accountId,
                senderId,
                channelLabel: status.channelLabels[channelId] ?? channelId,
                ...(unreachable ? { unreachable } : {}),
              };
            }),
          );
        }),
      );
      const prefs = await client.request<UsersPrefsGetResult>("users.prefs.get", {
        keys: [CHAT_APP_NOTIFICATIONS_KEY],
      });
      if (generation !== this.generation) {
        return;
      }
      this.accounts = linked.flat();
      const stored = prefs.status === "ok" ? prefs.entries[CHAT_APP_NOTIFICATIONS_KEY] : undefined;
      // SAFETY: only this view writes this key, and the Gateway normalizes every field it reads.
      this.settings = stored && typeof stored === "object" ? (stored as StoredSettings) : {};
      this.prompt =
        this.admin && this.accounts.length === 0 && !this.settings.linkPromptDismissed
          ? firstAllowlistEntry(status)
          : null;
      this.error = null;
    } catch (error) {
      if (generation === this.generation) {
        this.error = formatUiError(error);
      }
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.publish();
      }
    }
  }

  /** Runs one mutation; `apply` publishes its result only while the same connection is current. */
  private async run(
    work: (client: GatewayBrowserClient) => Promise<void>,
    apply: () => void = () => {},
  ) {
    const client = this.client;
    const generation = this.generation;
    if (!client || this.busy) {
      return;
    }
    this.busy = true;
    this.error = null;
    this.publish();
    try {
      await work(client);
      if (generation === this.generation) {
        apply();
      }
    } catch (error) {
      if (generation === this.generation) {
        this.error = formatUiError(error);
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.publish();
      }
    }
  }

  private save(next: StoredSettings) {
    return this.run(
      async (client) => {
        await client.request("users.prefs.set", {
          entries: { [CHAT_APP_NOTIFICATIONS_KEY]: next },
        });
      },
      () => {
        this.settings = next;
      },
    );
  }

  update(account: ChatAppAccount, patch: ChatAppAccountSettings) {
    return this.save({
      ...this.settings,
      accounts: {
        ...this.settings.accounts,
        [chatAppAccountKey(account)]: { ...this.settingsFor(account), ...patch },
      },
    });
  }

  /** Links the suggested allowlist entry to the signed-in person after they confirm. */
  linkPrompt() {
    const prompt = this.prompt;
    const profileId = this.profileId;
    if (!prompt || !profileId) {
      return Promise.resolve();
    }
    const generation = this.generation;
    let linked = false;
    return this.run(
      async (client) => {
        await client.request("users.linkChannelIdentity", {
          profileId,
          identity: {
            channelId: prompt.channelId,
            accountId: prompt.accountId,
            senderId: prompt.senderId,
          },
        });
      },
      () => {
        linked = true;
        this.prompt = null;
      },
    ).then(() => (linked && generation === this.generation ? this.load() : undefined));
  }

  dismissPrompt() {
    const next = { ...this.settings, linkPromptDismissed: true };
    // save() resolves after a refused write too. Hide the prompt only once that write is stored.
    return this.save(next).then(() => {
      if (this.settings !== next) {
        return;
      }
      this.prompt = null;
      this.publish();
    });
  }
}
