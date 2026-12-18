import {
  GATEWAY_OWNER_PROFILE_ID,
  type UsersChannelIdentityParams,
  type UsersChannelIdentityResult,
} from "../../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { formatUiError } from "../../lib/format-error.ts";

export type ChannelIdentityAccount = NonNullable<UsersChannelIdentityResult["accounts"]>[number];

export abstract class ProfileChannelIdentityStateBase {
  accounts: ChannelIdentityAccount[] = [];
  error: string | null = null;
  loading = false;
  available = false;
  protected client: GatewayBrowserClient | null = null;
  private profileId: string | null = null;
  private connectionId: string | null = null;
  protected generation = 0;

  constructor(readonly publish: () => void) {}

  protected abstract reconnectErrorMessage(): string;
  protected abstract loadStatusParams(): UsersChannelIdentityParams;
  protected abstract resetLocalState(): void;
  protected abstract disposePending(): void;
  protected abstract onAccountsLoaded(): void;

  protected beginLoadGuard(): () => boolean {
    const generation = this.generation;
    return () => generation === this.generation;
  }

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
    this.loading = false;
    this.resetLocalState();
    if (available) {
      void this.load();
    }
    this.publish();
  }

  dispose() {
    this.generation++;
    this.disposePending();
    this.client = null;
    this.available = false;
  }

  protected request(params: UsersChannelIdentityParams) {
    if (!this.client || !this.available) {
      throw new Error(this.reconnectErrorMessage());
    }
    return this.client.request<UsersChannelIdentityResult>("users.channelIdentity", params);
  }

  async load() {
    const isCurrent = this.beginLoadGuard();
    this.loading = true;
    this.publish();
    try {
      const result = await this.request(this.loadStatusParams());
      if (!isCurrent()) {
        return;
      }
      this.accounts = result.accounts ?? [];
      this.onAccountsLoaded();
      this.error = null;
    } catch (error) {
      if (isCurrent()) {
        this.error = formatUiError(error);
      }
    } finally {
      if (isCurrent()) {
        this.loading = false;
        this.publish();
      }
    }
  }
}
