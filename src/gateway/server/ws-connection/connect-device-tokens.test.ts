import { afterEach, expect, it, vi } from "vitest";
import * as tokens from "../../../infra/device-pairing-tokens.js";
import { captureGatewayAuthPolicy } from "../../auth-policy.js";
import {
  completeGatewayConnectDeviceTokens,
  createGatewayConnectDeviceTokenPreparation,
} from "./connect-device-tokens.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("fences person-bound credential publication when the profile row ends", async () => {
  let current = true;
  const state: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[1] &
    Parameters<typeof completeGatewayConnectDeviceTokens>[0] = {
    role: "operator",
    authResult: { ok: true, user: "person@example.test" },
    authMethod: "tailscale",
    authPolicy: captureGatewayAuthPolicy(
      {},
      { role: "operator", authMethod: "tailscale", verifiedIdentity: "person@example.test" },
    ),
    device: {
      id: "device",
      publicKey: "key",
      signature: "signature",
      signedAt: 1,
      nonce: "nonce",
    },
    isControlUi: false,
    isBrowserOperatorUi: true,
    isWebchat: false,
    trustedProxyAuthOk: false,
    sessionUsesSharedGatewayAuth: false,
    handoffBootstrapProfile: null,
    scopes: ["operator.admin"],
    deviceToken: null,
    bootstrapDeviceTokens: [],
  };
  const context: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[0] = {
    configSnapshot: { gateway: { openclawId: { enabled: true }, roles: { definitions: {} } } },
    hasBrowserOriginHeader: false,
    handler: { ingressAttribution: { kind: "direct" }, clients: [] },
  };
  const issue = vi.spyOn(tokens, "ensureDeviceToken").mockImplementation(async (params) => {
    expect(params.isIssuanceCurrent?.()).toBe(true);
    current = false;
    expect(params.isIssuanceCurrent?.()).toBe(false);
    return null;
  });
  state.prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(context, state, true);
  const prepared = completeGatewayConnectDeviceTokens(state, {
    profileId: "person",
    openclawIdAccountIds: ["account"],
    isCurrent: () => current,
  });
  await expect(prepared).rejects.toThrow("Device token issuance ended. Reconnect to retry.");
  expect(issue).toHaveBeenCalledOnce();
  expect(state.deviceToken).toBeNull();
  expect(state.bootstrapDeviceTokens).toEqual([]);
});

it("keeps the identity fence when issuing role-capped person credentials", async () => {
  let identityCurrent = true;
  let profileCurrent = true;
  const state: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[1] &
    Parameters<typeof completeGatewayConnectDeviceTokens>[0] = {
    role: "operator",
    authResult: { ok: true, user: "person@example.test" },
    authMethod: "tailscale",
    authPolicy: captureGatewayAuthPolicy(
      {},
      { role: "operator", authMethod: "tailscale", verifiedIdentity: "person@example.test" },
    ),
    device: {
      id: "device",
      publicKey: "key",
      signature: "signature",
      signedAt: 1,
      nonce: "nonce",
    },
    assertDeviceIdentityCurrent: () => {
      if (!identityCurrent) {
        throw new Error("Hybrid identity admission ended");
      }
    },
    isControlUi: false,
    isBrowserOperatorUi: true,
    isWebchat: false,
    trustedProxyAuthOk: false,
    sessionUsesSharedGatewayAuth: false,
    handoffBootstrapProfile: null,
    scopes: ["operator.admin"],
    deviceToken: null,
    bootstrapDeviceTokens: [],
  };
  const context: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[0] = {
    configSnapshot: { gateway: { openclawId: { enabled: true }, roles: { definitions: {} } } },
    hasBrowserOriginHeader: false,
    handler: { ingressAttribution: { kind: "direct" }, clients: [] },
  };
  const issue = vi.spyOn(tokens, "ensureDeviceToken").mockImplementation(async (params) => {
    expect(params.scopes).toEqual(["operator.read"]);
    expect(params.person?.deviceScopes).toEqual(["operator.admin"]);
    expect(params.onTokensRetired).toEqual(expect.any(Function));
    expect(params.isIssuanceCurrent?.()).toBe(true);
    identityCurrent = false;
    expect(params.isIssuanceCurrent?.()).toBe(false);
    identityCurrent = true;
    profileCurrent = false;
    expect(params.isIssuanceCurrent?.()).toBe(false);
    profileCurrent = true;
    expect(params.isIssuanceCurrent?.()).toBe(true);
    return null;
  });
  state.prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(context, state, true);
  await completeGatewayConnectDeviceTokens(
    state,
    { profileId: "person", isCurrent: () => profileCurrent },
    ["operator.read"],
  );
  expect(issue).toHaveBeenCalledOnce();
  expect(state.deviceToken).toBeNull();
  expect(state.bootstrapDeviceTokens).toEqual([]);
});
