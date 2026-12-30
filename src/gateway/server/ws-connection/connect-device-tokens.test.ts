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
    isNativeAppUi: false,
    isWebchat: false,
    trustedProxyAuthOk: false,
    sessionUsesSharedGatewayAuth: false,
    handoffBootstrapProfile: null,
    scopes: ["operator.admin"],
    deviceToken: null,
    bootstrapDeviceTokens: [],
  };
  const context: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[0] = {
    configSnapshot: { gateway: { roles: { definitions: {} } } },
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

it("does not issue a reusable token for a node admitted through a v2 channel", async () => {
  const peerKey = `iroh:${"01".repeat(32)}`;
  const issue = vi.spyOn(tokens, "ensureDeviceToken").mockResolvedValue(null);
  const prepare = createGatewayConnectDeviceTokenPreparation(
    {
      configSnapshot: {},
      hasBrowserOriginHeader: false,
      handler: { clients: [], ingressAttribution: { kind: "openclaw-id-tunnel", peerKey } },
    },
    {
      role: "node",
      authMethod: "trusted-proxy",
      authResult: {
        ok: true,
        openclawId: {
          kind: "node",
          peerKey,
          authority: { v: 2, clawId: "example", generation: "g1", grantId: "n1" },
        },
      },
      authPolicy: captureGatewayAuthPolicy({}, { role: "node", authMethod: "trusted-proxy" }),
      device: {
        id: "node-device",
        publicKey: "key",
        signature: "signature",
        signedAt: 1,
        nonce: "nonce",
      },
      isControlUi: false,
      isBrowserOperatorUi: false,
      isNativeAppUi: false,
      isWebchat: false,
      trustedProxyAuthOk: false,
      sessionUsesSharedGatewayAuth: false,
      handoffBootstrapProfile: null,
      scopes: [],
    },
    true,
  );
  await expect(prepare({ profileId: undefined, openclawIdMember: false })).resolves.toEqual({
    deviceToken: null,
    bootstrapDeviceTokens: [],
  });
  expect(issue).not.toHaveBeenCalled();
});
