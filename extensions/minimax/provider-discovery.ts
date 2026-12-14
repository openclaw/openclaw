import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import { buildMinimaxStaticProvider } from "./provider-catalog.js";

const minimaxProviderDiscovery: ProviderPlugin[] = ["minimax", "minimax-portal"].map((id) => ({
  id,
  label: "MiniMax",
  docsPath: "/providers/minimax",
  auth: [],
  staticCatalog: {
    order: "simple",
    run: async (ctx) => ({ providers: { [id]: buildMinimaxStaticProvider(ctx.env) } }),
  },
}));

export default minimaxProviderDiscovery;
