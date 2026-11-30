import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { AgentsPanel } from "../../lib/agents/panels.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";
import { ModelCatalogReader } from "../../lib/model-catalog-reader.ts";
import { readAgentModelCatalog } from "../../lib/model-catalog-store.ts";

/** Owns the selected agent's catalog receipt and recovery after Gateway suspension. */
export function createAgentModelCatalog(
  context: Pick<ApplicationContext, "gateway">,
  state: {
    client: GatewayBrowserClient | null;
    connected: boolean;
    agentsSelectedId: string | null;
    agentsPanel: AgentsPanel;
    chatModelCatalogRead: Promise<void> | null;
  },
  publish: () => void,
) {
  let recoveryPending = false;
  const reader = new ModelCatalogReader(publish, {
    isPresented: () => state.agentsPanel === "overview",
    onRead: (read) => {
      // A per-provider refresh failure keeps its rows; only a failed request rejects.
      const completion = read.then(() => {});
      // The notice can be absent while another agent panel is selected.
      void completion.catch(() => undefined);
      state.chatModelCatalogRead = completion;
    },
    onResult: settle,
    onError: settle,
  });

  function settle() {
    if (recoveryPending) {
      recoveryPending = false;
      recover();
    }
  }

  function recover() {
    if (isGatewayAvailable(context.gateway.snapshot) && reader.failed) {
      ensure({ refresh: true });
    }
  }

  function ensure(options: { refresh?: boolean } = {}) {
    const agentId = state.agentsSelectedId;
    if (!state.client || !state.connected || !agentId) {
      return;
    }
    if (reader.bind(context.gateway, { agentId })) {
      state.chatModelCatalogRead = null;
    }
    if (!reader.pending && (options.refresh || !state.chatModelCatalogRead || reader.failed)) {
      void reader.read();
    } else {
      reader.resume();
    }
  }

  return {
    ensure,
    read: () =>
      readAgentModelCatalog(state.connected ? state.client : null, state.agentsSelectedId),
    onAvailable() {
      if (reader.pending) {
        recoveryPending = true;
      } else {
        recover();
      }
    },
    reset() {
      reader.clear();
      recoveryPending = false;
      state.chatModelCatalogRead = null;
    },
  };
}
