import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { reserveExternalWindowForDeferredNavigation } from "../../lib/open-external-url.ts";
import { ProfileChannelIdentityStateBase } from "./channel-identity-state-base.ts";

export class DiscordIdentityState extends ProfileChannelIdentityStateBase {
  accountId = "";
  busy = false;
  flow: { requestId: string; accountId: string; nonce: string; url: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  get selected() {
    return this.accounts.find((account) => account.accountId === this.accountId);
  }
  protected override reconnectErrorMessage() {
    return t("profilePage.discord.reconnect");
  }
  protected override loadStatusParams() {
    return { action: "status", channelId: "discord" } as const;
  }
  protected override resetLocalState() {
    this.accountId = "";
    this.busy = false;
  }
  protected override disposePending() {
    const flow = this.flow;
    this.clearFlow();
    if (flow && this.client) {
      void this.client
        .request("users.channelIdentity", {
          action: "cancel",
          channelId: "discord",
          accountId: flow.accountId,
          requestId: flow.requestId,
        })
        .catch(() => {});
    }
  }
  protected override onAccountsLoaded() {
    if (!this.selected) {
      this.accountId =
        this.accounts.find((account) => account.senderIds.length > 0)?.accountId ??
        this.accounts.find((account) => account.available)?.accountId ??
        this.accounts[0]?.accountId ??
        "";
    }
  }
  private clearFlow() {
    clearTimeout(this.timer);
    if (this.flow) {
      document.cookie =
        "openclaw-channel-link-" + this.flow.nonce + "=; Path=/; Max-Age=0; SameSite=Lax";
    }
    this.flow = null;
  }
  async connect() {
    if (this.busy || !this.selected?.available || this.flow) {
      return;
    }
    const generation = this.generation;
    const accountId = this.accountId;
    const nonce = crypto.randomUUID();
    const cookie = "openclaw-channel-link-" + nonce;
    document.cookie =
      cookie +
      "=" +
      nonce +
      "; Path=/; Max-Age=300; SameSite=Lax" +
      (location.protocol === "https:" ? "; Secure" : "");
    const popup = reserveExternalWindowForDeferredNavigation();
    this.busy = true;
    this.error = null;
    this.publish();
    try {
      const result = await this.request({
        action: "start",
        channelId: "discord",
        accountId,
        browserNonce: nonce,
      });
      if (generation !== this.generation) {
        popup?.close();
        return;
      }
      if (!result.requestId || !result.authorizationUrl) {
        throw new Error(t("profilePage.discord.startFailed"));
      }
      this.flow = { requestId: result.requestId, accountId, nonce, url: result.authorizationUrl };
      if (popup) {
        popup.location.href = result.authorizationUrl;
      }
      this.timer = setTimeout(() => void this.poll(), 1500);
    } catch (error) {
      popup?.close();
      if (generation === this.generation) {
        this.error = formatUiError(error);
      }
    } finally {
      if (!this.flow || this.flow.nonce !== nonce) {
        document.cookie = cookie + "=; Path=/; Max-Age=0; SameSite=Lax";
      }
      if (generation === this.generation) {
        this.busy = false;
        this.publish();
      }
    }
  }
  private async poll() {
    const flow = this.flow;
    const generation = this.generation;
    if (!flow) {
      return;
    }
    try {
      const result = await this.request({
        action: "poll",
        channelId: "discord",
        accountId: flow.accountId,
        requestId: flow.requestId,
      });
      if (generation !== this.generation || this.flow !== flow) {
        return;
      }
      if (result.status === "pending") {
        this.timer = setTimeout(() => void this.poll(), 1500);
        return;
      }
      this.clearFlow();
      if (result.status === "linked") {
        await this.load();
      } else {
        this.error = result.message ?? t("profilePage.discord.incomplete");
      }
    } catch (error) {
      if (generation === this.generation && this.flow === flow) {
        this.clearFlow();
        this.error = formatUiError(error);
      }
    }
    if (generation === this.generation) {
      this.publish();
    }
  }
  async mutate(action: "disconnect" | "cancel") {
    if (this.busy) {
      return;
    }
    const generation = this.generation;
    const flow = this.flow;
    this.busy = true;
    this.error = null;
    this.publish();
    try {
      if (action === "cancel" && flow) {
        await this.request({
          action,
          channelId: "discord",
          accountId: flow.accountId,
          requestId: flow.requestId,
        });
      } else if (action === "disconnect") {
        await this.request({ action, channelId: "discord", accountId: this.accountId });
      }
      if (generation !== this.generation) {
        return;
      }
      this.clearFlow();
      await this.load();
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
}
