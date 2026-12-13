import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import {
  buildGoogleStaticCatalogProvider,
  buildGoogleVertexStaticCatalogProvider,
} from "./provider-catalog.js";
import { resolveGoogleVertexConfigApiKey } from "./vertex-adc-config.js";

const googleProviderDiscovery: ProviderPlugin = {
  id: "google",
  label: "Google",
  docsPath: "/providers/models",
  auth: [],
  resolveConfigApiKey: ({ provider, env }) =>
    provider === "google-vertex" ? resolveGoogleVertexConfigApiKey(env) : undefined,
  staticCatalog: {
    order: "simple",
    run: async (ctx) => ({
      providers: {
        google: buildGoogleStaticCatalogProvider(ctx.manifestModelDefaults),
        "google-vertex": buildGoogleVertexStaticCatalogProvider(),
      },
    }),
  },
};

export default googleProviderDiscovery;
