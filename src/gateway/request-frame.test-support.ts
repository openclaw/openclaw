import { buildDeviceAuthPayload } from "../../packages/gateway-client/src/device-auth.js";

export const gatewayRequest = <P>(id: string, method: string, params: P) => ({
  type: "req" as const,
  id,
  method,
  params,
});

export const gatewayHandlerRequest = <P>(method: string, params: P) => ({
  req: gatewayRequest(method, method, params),
  params,
});

export async function createSignedDevice(params: {
  token?: string | null;
  scopes: string[];
  clientId: string;
  clientMode: string;
  role?: "operator" | "node";
  identityPath?: string;
  nonce: string;
  signedAtMs?: number;
}) {
  const { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem, signDevicePayload } =
    await import("../infra/device-identity.js");
  const identity = params.identityPath
    ? loadOrCreateDeviceIdentity({ path: params.identityPath })
    : loadOrCreateDeviceIdentity();
  const signedAtMs = params.signedAtMs ?? Date.now();
  const payload = buildDeviceAuthPayload({
    ...params,
    deviceId: identity.deviceId,
    role: params.role ?? "operator",
    signedAtMs,
    token: params.token ?? null,
  });
  return {
    identity,
    signedAtMs,
    device: {
      id: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      signature: signDevicePayload(identity.privateKeyPem, payload),
      signedAt: signedAtMs,
      nonce: params.nonce,
    },
  };
}
