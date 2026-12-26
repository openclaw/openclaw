import { describe, expect, it } from "vitest";
import { isMcpOAuthStoreBoundToClient, type McpOAuthClientBinding } from "./mcp-oauth-status.js";
import type { McpOAuthStore } from "./mcp-oauth-store.js";

const fixedClient: McpOAuthClientBinding = {
  client_id: "synthetic-client",
  issuer: "https://auth.example.test",
};

describe("MCP OAuth client registration binding", () => {
  it.each<{
    name: string;
    store: McpOAuthStore;
    configuredClient: McpOAuthClientBinding | undefined;
    expected: boolean;
  }>([
    {
      name: "matching fixed client",
      store: { preRegisteredClient: true, clientInformation: fixedClient },
      configuredClient: fixedClient,
      expected: true,
    },
    {
      name: "metadata-mode entry with the same client ID and issuer",
      store: {
        clientInformation: {
          ...fixedClient,
          redirect_uris: ["http://127.0.0.1:8989/oauth/callback"],
        },
      },
      configuredClient: fixedClient,
      expected: false,
    },
    {
      name: "markerless default-mode entry without a fixed client",
      store: { clientInformation: fixedClient },
      configuredClient: undefined,
      expected: true,
    },
  ])("reports $name as bound=$expected", ({ store, configuredClient, expected }) => {
    expect(isMcpOAuthStoreBoundToClient(store, configuredClient)).toBe(expected);
  });
});
