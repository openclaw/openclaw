import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { ChannelsStatusResult } from "../../../../packages/gateway-protocol/src/schema/channels.ts";
import type {
  NotificationSessionScope,
  WebPushDetailLevel,
} from "../../../../packages/gateway-protocol/src/schema/push.ts";
import {
  GATEWAY_OWNER_PROFILE_ID,
  type UsersChannelIdentityResult,
  type UsersPrefsGetResult,
  type UsersPrefsSetResult,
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
type ChatAppActionError = { kind: "rejected"; message: string } | { kind: "unconfirmed" };
type EnabledPreview = { key: string; enabled: boolean };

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
  readError: string | null = null;
  private client: GatewayBrowserClient | null = null;
  private profileId: string | null = null;
  private connectionId: string | null = null;
  private admin = false;
  private hasPersonalPreferences = true;
  private enabledPreview: EnabledPreview | undefined;
  private generation = 0;
  constructor(
    readonly publish: () => void,
    readonly onActionError: (error: ChatAppActionError) => void,
  ) {}

  get visible() {
    return this.available && this.hasPersonalPreferences;
  }

  get disabled() {
    return this.busy || this.loading || this.readError !== null;
  }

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
    this.enabledPreview = undefined;
    this.prompt = null;
    this.readError = null;
    this.hasPersonalPreferences = true;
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
    this.enabledPreview = undefined;
  }

  settingsFor(account: ChatAppAccount): ChatAppAccountSettings {
    const key = chatAppAccountKey(account);
    const stored = this.storedSettingsFor(key);
    const preview = this.enabledPreview;
    return preview?.key === key ? { ...stored, enabled: preview.enabled } : stored;
  }

  private storedSettingsFor(key: string): ChatAppAccountSettings {
    const accounts = this.settings.accounts;
    return accounts && Object.hasOwn(accounts, key) ? (accounts[key] ?? {}) : {};
  }

  private async load(): Promise<boolean> {
    const client = this.client;
    const generation = this.generation;
    if (!client || !this.available) {
      return false;
    }
    this.loading = true;
    this.publish();
    try {
      const status = await client.request<ChannelsStatusResult>("channels.status", {});
      if (generation !== this.generation) {
        return false;
      }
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
      if (generation !== this.generation) {
        return false;
      }
      const prefs = await client.request<UsersPrefsGetResult>("users.prefs.get", {
        keys: [CHAT_APP_NOTIFICATIONS_KEY],
      });
      if (generation !== this.generation) {
        return false;
      }
      this.hasPersonalPreferences = prefs.status === "ok";
      if (prefs.status !== "ok") {
        return false;
      }
      this.accounts = linked.flat();
      const stored = prefs.entries[CHAT_APP_NOTIFICATIONS_KEY];
      // SAFETY: only this view writes this key, and the Gateway normalizes every field it reads.
      this.settings = stored && typeof stored === "object" ? (stored as StoredSettings) : {};
      this.prompt =
        this.admin && this.accounts.length === 0 && !this.settings.linkPromptDismissed
          ? firstAllowlistEntry(status)
          : null;
      this.readError = null;
      return true;
    } catch (error) {
      if (generation === this.generation) {
        this.readError = formatUiError(error, "Request failed");
      }
      return false;
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.publish();
      }
    }
  }

  /** Runs one mutation; `apply` publishes its result only while the same connection is current. */
  private async run<Result>(
    work: (client: GatewayBrowserClient) => Promise<Result>,
    apply: (result: Result) => void | Promise<void>,
    confirmed: () => boolean,
    enabledPreview?: EnabledPreview,
  ) {
    const client = this.client;
    const generation = this.generation;
    if (!client || !this.visible || this.disabled) {
      return;
    }
    this.busy = true;
    this.enabledPreview = enabledPreview;
    this.publish();
    try {
      const result = await work(client);
      if (generation === this.generation) {
        await apply(result);
      }
    } catch (error) {
      if (generation === this.generation) {
        // A lost reply is not a rejection. Let the same profile's read-back settle the action.
        const rejected = isGatewayProtocolResponseError(error);
        const readBack = !rejected && (await this.load());
        if (generation === this.generation && (!readBack || !confirmed())) {
          this.onActionError(
            rejected
              ? { kind: "rejected", message: formatUiError(error) }
              : { kind: "unconfirmed" },
          );
        }
      }
    } finally {
      if (generation === this.generation) {
        this.enabledPreview = undefined;
        this.busy = false;
        this.publish();
      }
    }
  }

  private save(next: StoredSettings, confirmed: () => boolean, enabledPreview?: EnabledPreview) {
    return this.run(
      (client) =>
        client.request<UsersPrefsSetResult>(
          "users.prefs.set",
          {
            entries: { [CHAT_APP_NOTIFICATIONS_KEY]: next },
          },
          { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        ),
      (result) => {
        if (result.status !== "ok") {
          this.hasPersonalPreferences = result.status !== "no_durable_identity";
          this.onActionError({ kind: "rejected", message: "" });
          return;
        }
        this.settings = next;
        if (next.linkPromptDismissed) {
          this.prompt = null;
        }
      },
      confirmed,
      enabledPreview,
    );
  }

  update(account: ChatAppAccount, patch: ChatAppAccountSettings) {
    const key = chatAppAccountKey(account);
    const enabled = patch.enabled;
    if (
      enabled !== undefined &&
      !this.accounts.some((linked) => chatAppAccountKey(linked) === key)
    ) {
      return Promise.resolve();
    }
    return this.save(
      {
        ...this.settings,
        accounts: {
          ...this.settings.accounts,
          [key]: { ...this.storedSettingsFor(key), ...patch },
        },
      },
      () => {
        const saved = this.storedSettingsFor(key);
        return Object.entries(patch).every(
          ([field, value]) => stableStringify(Reflect.get(saved, field)) === stableStringify(value),
        );
      },
      enabled === undefined ? undefined : { key, enabled },
    );
  }

  /** Links the suggested allowlist entry to the signed-in person after they confirm. */
  linkPrompt() {
    const prompt = this.prompt;
    const profileId = this.profileId;
    if (!prompt || !profileId) {
      return Promise.resolve();
    }
    const key = chatAppAccountKey(prompt);
    return this.run(
      (client) =>
        client.request(
          "users.linkChannelIdentity",
          {
            profileId,
            identity: {
              channelId: prompt.channelId,
              accountId: prompt.accountId,
              senderId: prompt.senderId,
            },
          },
          { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        ),
      async () => {
        this.prompt = null;
        await this.load();
      },
      () => this.accounts.some((account) => chatAppAccountKey(account) === key),
    );
  }

  dismissPrompt() {
    return this.save(
      { ...this.settings, linkPromptDismissed: true },
      () => this.settings.linkPromptDismissed === true,
    );
  }
}
