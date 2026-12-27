import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { requestProviderUsage } from "../../lib/provider-usage-request.ts";
import type { UsageRefreshPolicy } from "../usage/refresh-policy.ts";
import type { ModelProviderCard } from "./data.ts";
import type { ModelProvidersData } from "./load.ts";
import { accountUsageMethod, hasIndependentUsage, isOrganizationUsage } from "./view-status.tsx";

export class ModelProviderSupplementalLoader {
  private request: AbortController | null = null;
  private forceReload = false;

  constructor(
    private readonly notify: () => void,
    private readonly options: {
      isCoreLoading: () => boolean;
      getAgentId: () => string;
      getGateway: () => Pick<GatewayPageBinding, "connected" | "client" | "epoch" | "isCurrent">;
      getData: () => ModelProvidersData | null;
      getDataClient: () => GatewayBrowserClient | null;
      setData: (data: ModelProvidersData) => void;
      setDataClient: (client: GatewayBrowserClient | null) => void;
      refreshPolicy: UsageRefreshPolicy;
    },
  ) {}

  get loading(): boolean {
    return this.request !== null;
  }

  adoptCoreData(client: GatewayBrowserClient | null, data: ModelProvidersData): void {
    const previous = client === this.options.getDataClient() ? this.options.getData() : null;
    this.options.setData({
      ...data,
      providerUsage: previous?.providerUsage ?? data.providerUsage,
      providerUsageFailed: previous?.providerUsageFailed ?? data.providerUsageFailed,
    });
    this.options.setDataClient(client);
    // A targeted sign-in refresh can carry the previous summary through unchanged.
    if (
      data.providerUsageFailed ||
      (data.providerUsage !== null && data.providerUsage !== previous?.providerUsage)
    ) {
      this.forceReload = false;
      this.options.refreshPolicy.markProviderLoaded(
        data.providerUsageFailed || data.providerUsage?.refreshing === true
          ? null
          : (data.updatedAt ?? Date.now()),
      );
    }
    if (
      client &&
      !this.options.isCoreLoading() &&
      !this.loading &&
      (previous?.providerUsage == null || this.forceReload) &&
      data.providerUsage === null &&
      !data.providerUsageFailed
    ) {
      void this.loadUsage(client);
    }
  }

  resume(): void {
    const data = this.options.getData();
    const client = this.options.getDataClient();
    if (
      data &&
      client &&
      !this.options.isCoreLoading() &&
      !this.loading &&
      (this.forceReload || (data.providerUsage === null && !data.providerUsageFailed))
    ) {
      void this.loadUsage(client);
    }
  }

  retireAccountUsage(
    cards: readonly ModelProviderCard[],
    target?: { providerId?: string; profileId?: string },
  ): void {
    const data = this.options.getData();
    if (!data) {
      return;
    }
    const affected = new Set(
      cards
        .filter((card) => {
          if (target?.providerId && card.id !== canonicalModelAuthProviderId(target.providerId)) {
            return false;
          }
          if (
            target?.profileId &&
            !card.profiles.some((profile) => profile.profileId === target.profileId)
          ) {
            return false;
          }
          // Read-only viewers can see a profile summary without its account controls.
          return (
            card.usage?.usageSource === "profile" ||
            (!hasIndependentUsage(card) &&
              !isOrganizationUsage(card) &&
              card.profiles.some((profile) =>
                accountUsageMethod(card.profileProviderIds[profile.profileId] ?? card.id, profile),
              ))
          );
        })
        .map((card) => card.id),
    );
    // The first sign-in has no old row to retire. It still needs the bounded summary retry.
    this.options.refreshPolicy.markProviderLoaded(null);
    if (!affected.size) {
      if (this.request && !target) {
        this.cancelGeneration();
      }
      return;
    }
    const { providerUsage, authStatus } = data;
    this.options.setData({
      ...data,
      providerUsage: providerUsage && {
        ...providerUsage,
        refreshing: true,
        providers: providerUsage.providers.filter(
          (item) => !affected.has(canonicalModelAuthProviderId(item.provider)),
        ),
      },
      authStatus: authStatus && {
        ...authStatus,
        providers: authStatus.providers.map((item) => {
          if (!item.usage || !affected.has(canonicalModelAuthProviderId(item.provider))) {
            return item;
          }
          const { usage: _usage, ...provider } = item;
          return provider;
        }),
      },
    });
    this.cancelGeneration();
  }

  invalidate(): void {
    this.forceReload = true;
    this.options.refreshPolicy.resetPayload();
    this.cancelGeneration();
  }

  beginCoreRefresh(force: boolean): void {
    if (force) {
      this.cancelGeneration();
      this.forceReload = true;
      this.options.refreshPolicy.resetPayload();
    }
  }

  private cancelGeneration(): void {
    this.request?.abort();
    this.request = null;
    this.notify();
  }

  async loadUsage(explicitClient?: GatewayBrowserClient): Promise<void> {
    const gateway = this.options.getGateway();
    const client = explicitClient ?? gateway.client;
    if (!gateway.connected || !client || client !== this.options.getDataClient()) {
      return;
    }
    this.forceReload = false;
    const epoch = gateway.epoch;
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.notify();
    try {
      const providerUsage = await requestProviderUsage(client, {
        agentId: this.options.getAgentId(),
        signal: request.signal,
      });
      if (this.request !== request) {
        return;
      }
      const current = this.options.getData();
      if (
        current &&
        client === this.options.getDataClient() &&
        this.options.getGateway().isCurrent({ client, epoch })
      ) {
        this.options.setData({
          ...current,
          providerUsage: providerUsage.ok ? providerUsage.value : current.providerUsage,
          providerUsageFailed: !providerUsage.ok,
        });
        this.options.refreshPolicy.markProviderLoaded(
          providerUsage.ok && providerUsage.value.refreshing !== true ? Date.now() : null,
        );
      }
    } catch {
    } finally {
      if (this.request === request) {
        this.request = null;
        void this.options.refreshPolicy.flushPending();
        this.notify();
      }
    }
  }
}
