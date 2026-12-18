import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  type ChannelIdentityAccount,
  ProfileChannelIdentityStateBase,
} from "./channel-identity-state-base.ts";

export type ChannelAccount = ChannelIdentityAccount;
type ChannelLinkCode = { key: string; code: string; expiresAt: number };

export const channelAccountKey = (account: Pick<ChannelAccount, "channelId" | "accountId">) =>
  JSON.stringify([account.channelId, account.accountId]);

export class ChannelAccountsState extends ProfileChannelIdentityStateBase {
  busy: string | null = null;
  pending: ChannelLinkCode | null = null;
  private sequence = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  protected override reconnectErrorMessage() {
    return t("profilePage.channelAccounts.reconnect");
  }
  protected override loadStatusParams() {
    return { action: "status" } as const;
  }
  protected override resetLocalState() {
    this.busy = null;
  }
  protected override disposePending() {
    this.clearPending();
  }
  protected override beginLoadGuard() {
    const generation = this.generation;
    const sequence = ++this.sequence;
    return () => generation === this.generation && sequence === this.sequence;
  }
  protected override onAccountsLoaded() {
    const pending = this.pending;
    if (
      pending &&
      this.accounts.some(
        (account) => channelAccountKey(account) === pending.key && account.senderIds.length > 0,
      )
    ) {
      this.clearPending();
    }
  }
  private clearPending() {
    clearTimeout(this.timer);
    this.pending = null;
  }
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
