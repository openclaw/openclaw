import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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

const CHAT_APP_NOTIFICATIONS_KEY = "notifications.channels.v1";
const MAX_CHAT_APP_SAVE_ATTEMPTS = 5;

export const CHAT_APP_CATEGORIES = [
  "approvalRequested",
  "agentQuestion",
  "humanMentioned",
  "agentFinished",
  "scheduledTaskFinished",
  "scheduledTaskFailed",
  "accountSecurity",
] as const;
type ChatAppCategory = (typeof CHAT_APP_CATEGORIES)[number];

export type ChatAppAccount = {
  channelId: string;
  accountId: string;
  senderId: string;
  channelLabel: string;
  unreachable?: string;
};

export type ChatAppAccountSettings = {
  enabled?: boolean;
  categories?: Partial<Record<ChatAppCategory, boolean>>;
  detailLevel?: WebPushDetailLevel;
  sessionScope?: NotificationSessionScope;
};

export type ChatAppAccountPatch = Omit<ChatAppAccountSettings, "categories"> & {
  categories?: Partial<Record<ChatAppCategory, boolean | undefined>>;
};

function parseAccountSettings(value: unknown): ChatAppAccountSettings {
  if (!isRecord(value)) {
    return {};
  }
  const settings: ChatAppAccountSettings = {};
  if (typeof value.enabled === "boolean") {
    settings.enabled = value.enabled;
  }
  if (
    value.detailLevel === "private" ||
    value.detailLevel === "identified" ||
    value.detailLevel === "detailed"
  ) {
    settings.detailLevel = value.detailLevel;
  }
  if (value.sessionScope === "involving-me" || value.sessionScope === "all") {
    settings.sessionScope = value.sessionScope;
  }
  if (isRecord(value.categories)) {
    const categories: Partial<Record<ChatAppCategory, boolean>> = {};
    for (const category of CHAT_APP_CATEGORIES) {
      const entry = value.categories[category];
      if (typeof entry === "boolean") {
        categories[category] = entry;
      }
    }
    if (Object.keys(categories).length > 0) {
      settings.categories = categories;
    }
  }
  return settings;
}

function parseStoredSettings(value: unknown): StoredSettings {
  if (!isRecord(value)) {
    return {};
  }
  const settings: StoredSettings = {};
  if (typeof value.linkPromptDismissed === "boolean") {
    settings.linkPromptDismissed = value.linkPromptDismissed;
  }
  if (isRecord(value.accounts)) {
    const accounts: Record<string, ChatAppAccountSettings> = {};
    for (const [key, entry] of Object.entries(value.accounts)) {
      accounts[key] = parseAccountSettings(entry);
    }
    settings.accounts = accounts;
  }
  return settings;
}

function applyAccountPatch(
  current: ChatAppAccountSettings,
  patch: ChatAppAccountPatch,
): ChatAppAccountSettings {
  const next: ChatAppAccountSettings = { ...current };
  if (Object.hasOwn(patch, "enabled")) {
    if (patch.enabled === undefined) {
      delete next.enabled;
    } else {
      next.enabled = patch.enabled;
    }
  }
  if (Object.hasOwn(patch, "detailLevel")) {
    if (patch.detailLevel === undefined) {
      delete next.detailLevel;
    } else {
      next.detailLevel = patch.detailLevel;
    }
  }
  if (Object.hasOwn(patch, "sessionScope")) {
    if (patch.sessionScope === undefined) {
      delete next.sessionScope;
    } else {
      next.sessionScope = patch.sessionScope;
    }
  }
  if (Object.hasOwn(patch, "categories")) {
    if (patch.categories === undefined) {
      delete next.categories;
    } else {
      const categories: Partial<Record<ChatAppCategory, boolean>> = { ...current.categories };
      for (const category of CHAT_APP_CATEGORIES) {
        if (!Object.hasOwn(patch.categories, category)) {
          continue;
        }
        const value = patch.categories[category];
        if (value === undefined) {
          delete categories[category];
        } else {
          categories[category] = value;
        }
      }
      if (Object.keys(categories).length > 0) {
        next.categories = categories;
      } else {
        delete next.categories;
      }
    }
  }
  return next;
}

function accountMatchesPatch(saved: ChatAppAccountSettings, patch: ChatAppAccountPatch): boolean {
  if (Object.hasOwn(patch, "enabled") && saved.enabled !== patch.enabled) {
    return false;
  }
  if (Object.hasOwn(patch, "detailLevel") && saved.detailLevel !== patch.detailLevel) {
    return false;
  }
  if (Object.hasOwn(patch, "sessionScope") && saved.sessionScope !== patch.sessionScope) {
    return false;
  }
  if (Object.hasOwn(patch, "categories")) {
    if (patch.categories === undefined) {
      return saved.categories === undefined || Object.keys(saved.categories).length === 0;
    }
    for (const category of CHAT_APP_CATEGORIES) {
      if (!Object.hasOwn(patch.categories, category)) {
        continue;
      }
      if (saved.categories?.[category] !== patch.categories[category]) {
        return false;
      }
    }
  }
  return true;
}

type StoredSettings = {
  accounts?: Record<string, ChatAppAccountSettings>;
  linkPromptDismissed?: boolean;
};
type ChatAppActionError = { kind: "rejected"; message: string } | { kind: "unconfirmed" };
type EnabledPreview = { key: string; enabled: boolean };

export function chatAppAccountKey(
  account: Pick<ChatAppAccount, "channelId" | "accountId" | "senderId">,
) {
  return JSON.stringify([account.channelId, account.accountId, account.senderId]);
}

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
  private storedEntry: unknown = null;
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
    this.storedEntry = null;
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

  private applyLoadedPreferences(prefs: UsersPrefsGetResult): boolean {
    this.hasPersonalPreferences = prefs.status === "ok";
    if (prefs.status !== "ok") {
      this.storedEntry = null;
      this.settings = {};
      return false;
    }
    const hasStored = Object.hasOwn(prefs.entries, CHAT_APP_NOTIFICATIONS_KEY);
    const stored = hasStored ? prefs.entries[CHAT_APP_NOTIFICATIONS_KEY] : undefined;
    this.storedEntry = hasStored && stored !== undefined ? stored : null;
    this.settings = parseStoredSettings(stored);
    if (this.settings.linkPromptDismissed) {
      this.prompt = null;
    }
    return true;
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
      if (!this.applyLoadedPreferences(prefs)) {
        return false;
      }
      this.accounts = linked.flat();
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

  private save(
    applyChange: (current: StoredSettings) => StoredSettings,
    confirmed: () => boolean,
    enabledPreview?: EnabledPreview,
  ) {
    const generation = this.generation;
    return this.run(
      async (client) => {
        for (let attempt = 0; attempt < MAX_CHAT_APP_SAVE_ATTEMPTS; attempt += 1) {
          const next = applyChange(this.settings);
          const result = await client.request<UsersPrefsSetResult>(
            "users.prefs.set",
            {
              entries: { [CHAT_APP_NOTIFICATIONS_KEY]: next },
              expectedEntries: { [CHAT_APP_NOTIFICATIONS_KEY]: this.storedEntry },
            },
            { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
          );
          if (generation !== this.generation) {
            return { status: "stale" as const };
          }
          if (result.status === "ok") {
            return { status: "ok" as const, next };
          }
          if (result.status !== "conflict" || attempt + 1 >= MAX_CHAT_APP_SAVE_ATTEMPTS) {
            return { status: result.status };
          }
          const refreshed = await client.request<UsersPrefsGetResult>(
            "users.prefs.get",
            { keys: [CHAT_APP_NOTIFICATIONS_KEY] },
            { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
          );
          if (generation !== this.generation) {
            return { status: "stale" as const };
          }
          if (refreshed.status !== "ok") {
            this.applyLoadedPreferences(refreshed);
            return { status: refreshed.status };
          }
          this.applyLoadedPreferences(refreshed);
        }
        return { status: "conflict" as const };
      },
      (outcome) => {
        if (outcome.status === "stale") {
          return;
        }
        if (outcome.status !== "ok") {
          this.hasPersonalPreferences = outcome.status !== "no_durable_identity";
          this.onActionError({ kind: "rejected", message: "" });
          return;
        }
        this.settings = outcome.next;
        this.storedEntry = outcome.next;
        if (outcome.next.linkPromptDismissed) {
          this.prompt = null;
        }
      },
      confirmed,
      enabledPreview,
    );
  }

  update(account: ChatAppAccount, patch: ChatAppAccountPatch) {
    const key = chatAppAccountKey(account);
    const enabled = patch.enabled;
    if (
      enabled !== undefined &&
      !this.accounts.some((linked) => chatAppAccountKey(linked) === key)
    ) {
      return Promise.resolve();
    }
    return this.save(
      (current) => {
        const existing =
          current.accounts && Object.hasOwn(current.accounts, key)
            ? (current.accounts[key] ?? {})
            : {};
        return {
          ...current,
          accounts: {
            ...current.accounts,
            [key]: applyAccountPatch(existing, patch),
          },
        };
      },
      () => accountMatchesPatch(this.storedSettingsFor(key), patch),
      enabled === undefined ? undefined : { key, enabled },
    );
  }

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
      (current) => ({ ...current, linkPromptDismissed: true }),
      () => this.settings.linkPromptDismissed === true,
    );
  }
}
