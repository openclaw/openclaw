import { describe, expect, it } from "vitest";
import {
  isMcpOAuthStoreBoundToClient,
  type McpOAuthClientBinding,
  projectMcpOAuthCredentialsStatus,
} from "./mcp-oauth-status.js";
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

describe("MCP OAuth pending sign-in status", () => {
  const pending = {
    lastAuthorizationUrl: `${fixedClient.issuer}/authorize?state=fixture-state`,
    codeVerifier: "fixture-verifier",
    redirectUrl: "http://127.0.0.1:8989/oauth/callback",
  };
  const fixedPending: McpOAuthStore = {
    ...pending,
    preRegisteredClient: true,
    clientInformation: fixedClient,
  };
  const dynamicPending: McpOAuthStore = {
    ...pending,
    clientInformation: { ...fixedClient, client_id: "dynamic-client" },
  };
  const otherClient = { ...fixedClient, client_id: "other-client" };
  const otherIssuer = { ...fixedClient, issuer: "https://other.example.test" };

  it.each<{
    name: string;
    store: McpOAuthStore;
    client: McpOAuthClientBinding | undefined;
    state: string;
  }>([
    {
      name: "the same fixed client",
      store: fixedPending,
      client: fixedClient,
      state: "pending-authorization",
    },
    {
      name: "another client ID",
      store: fixedPending,
      client: otherClient,
      state: "requires-authorization",
    },
    {
      name: "another issuer",
      store: fixedPending,
      client: otherIssuer,
      state: "requires-authorization",
    },
    {
      name: "a removed fixed client",
      store: fixedPending,
      client: undefined,
      state: "requires-authorization",
    },
    {
      name: "a fixed client added after dynamic registration",
      store: dynamicPending,
      client: fixedClient,
      state: "requires-authorization",
    },
    {
      name: "dynamic registration",
      store: dynamicPending,
      client: undefined,
      state: "pending-authorization",
    },
    { name: "an empty store", store: {}, client: fixedClient, state: "unauthenticated" },
  ])("reports $state for $name", ({ store, client, state }) => {
    expect(projectMcpOAuthCredentialsStatus(store, { client })).toEqual({ state });
  });
});
