import {
  GATEWAY_OWNER_PROFILE_ID,
  type UsersChannelIdentityParams,
  type UsersChannelIdentityResult,
} from "../../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";

export type ChannelAccount = NonNullable<UsersChannelIdentityResult["accounts"]>[number];
export type ChannelLinkCode = { key: string; code: string; expiresAt: number };

export const channelAccountKey = (account: Pick<ChannelAccount, "channelId" | "accountId">) =>
  JSON.stringify([account.channelId, account.accountId]);

/** Lists the member's channel accounts and issues direct-message link codes for them. */
export class ChannelAccountsState {
  accounts: ChannelAccount[] = [];
  error: string | null = null;
  loading = false;
  busy: string | null = null;
  available = false;
  pending: ChannelLinkCode | null = null;
  private client: GatewayBrowserClient | null = null;
  private profileId: string | null = null;
  private connectionId: string | null = null;
  private generation = 0;
  // Each read or write takes a newer number; only the latest read may publish accounts.
  private sequence = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(readonly publish: () => void) {}
  sync(snapshot: ApplicationGatewaySnapshot) {
    const profileId = snapshot.selfUser?.id ?? null;
    const connectionId = snapshot.hello?.server?.connId ?? null;
    const available =
      snapshot.phase === "connected" &&
      Boolean(profileId) &&
      profileId !== GATEWAY_OWNER_PROFILE_ID &&
      hasOperatorSelfReadAccess(snapshot.hello?.auth ?? null);
    if (
      this.client === snapshot.client &&
      this.profileId === profileId &&
      this.connectionId === connectionId &&
      this.available === available
    ) {
      return;
    }
    this.dispose();
    this.client = snapshot.client;
    this.profileId = profileId;
    this.connectionId = connectionId;
    this.available = available;
    this.accounts = [];
    this.error = null;
    this.busy = null;
    this.loading = false;
    if (available) {
      void this.load();
    }
    this.publish();
  }
  private clearPending() {
    clearTimeout(this.timer);
    this.pending = null;
  }
  dispose() {
    this.generation++;
    this.clearPending();
    this.client = null;
    this.available = false;
  }
  private request(params: UsersChannelIdentityParams) {
    if (!this.client || !this.available) {
      throw new Error(t("profilePage.channelAccounts.reconnect"));
    }
    return this.client.request<UsersChannelIdentityResult>("users.channelIdentity", params);
  }
  async load() {
    const generation = this.generation;
    const sequence = ++this.sequence;
    this.loading = true;
    this.publish();
    try {
      const result = await this.request({ action: "status" });
      if (generation !== this.generation || sequence !== this.sequence) {
        return;
      }
      this.accounts = result.accounts ?? [];
      const pending = this.pending;
      if (
        pending &&
        this.accounts.some(
          (account) => channelAccountKey(account) === pending.key && account.senderIds.length > 0,
        )
      ) {
        this.clearPending();
      }
      this.error = null;
    } catch (error) {
      if (generation === this.generation && sequence === this.sequence) {
        this.error = formatUiError(error);
      }
    } finally {
      if (generation === this.generation && sequence === this.sequence) {
        this.loading = false;
        this.publish();
      }
    }
  }
  /** `code` asks for a new link code; `disconnect` removes links and any pending code. */
  async mutate(action: "code" | "disconnect", account: ChannelAccount) {
    if (this.busy) {
      return;
    }
    const generation = this.generation;
    const key = channelAccountKey(account);
    this.sequence++;
    this.busy = key;
    this.error = null;
    this.publish();
    try {
      const result = await this.request({
        action,
        channelId: account.channelId,
        accountId: account.accountId,
      });
      if (generation !== this.generation) {
        return;
      }
      this.clearPending();
      if (action === "code") {
        if (!result.code || !result.expiresAt) {
          throw new Error(t("profilePage.channelAccounts.codeFailed"));
        }
        this.pending = { key, code: result.code, expiresAt: result.expiresAt };
        this.timer = setTimeout(
          () => {
            if (this.pending?.code === result.code) {
              this.pending = null;
              this.publish();
            }
          },
          Math.max(0, result.expiresAt - Date.now()),
        );
      } else {
        await this.load();
      }
    } catch (error) {
      if (generation === this.generation) {
        this.error = formatUiError(error);
      }
    } finally {
      if (generation === this.generation) {
        this.busy = null;
        this.publish();
      }
    }
  }
}
