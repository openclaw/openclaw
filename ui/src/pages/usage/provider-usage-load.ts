import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestProviderUsage } from "../../lib/provider-usage-request.ts";
import type { ProviderUsageSummary } from "./data-types.ts";

export function createProviderUsageLoader(options: {
  client: () => GatewayBrowserClient | null;
  isCurrent: (epoch: unknown) => boolean;
  epoch: () => unknown;
  onResult: () => void;
  onSettled: () => void;
}) {
  let active: AbortController | null = null;
  let interrupted = false;
  let summary: ProviderUsageSummary | null = null;
  let unavailable = false;
  let incomplete = false;
  const cancel = () => {
    interrupted ||= active !== null;
    active?.abort();
    active = null;
  };
  return {
    get pending() {
      return active !== null;
    },
    get summary() {
      return summary;
    },
    get unavailable() {
      return unavailable;
    },
    get incomplete() {
      return incomplete;
    },
    reset() {
      summary = null;
      unavailable = false;
      incomplete = false;
    },
    cancel,
    resume(): Promise<void> {
      return interrupted ? this.load() : Promise.resolve();
    },
    async load(): Promise<void> {
      const client = options.client();
      if (!client) {
        return;
      }
      cancel();
      interrupted = false;
      const request = new AbortController();
      active = request;
      const epoch = options.epoch();
      try {
        const result = await requestProviderUsage(client, { signal: request.signal });
        if (active === request && options.isCurrent(epoch)) {
          unavailable = !result.ok;
          incomplete = !result.ok || result.value.refreshing === true;
          if (result.ok && !incomplete) {
            summary = result.value;
          }
          options.onResult();
        }
      } catch {
      } finally {
        if (active === request) {
          active = null;
          options.onSettled();
        }
      }
    },
  };
}
