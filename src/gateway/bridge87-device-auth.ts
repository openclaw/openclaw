import { normalizeDeviceMetadataForAuth } from "../../packages/gateway-client/src/device-auth.js";
import type { ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import {
  base64urlToBytes,
  bridge87Digest,
  bridge87Ed25519Signer,
  canonicalize,
  formatEd25519PublicKey,
  parseBridge87Envelope,
  signBridge87Envelope,
  utf8,
  verifyBridge87Envelope,
  type Bridge87Signer,
  type Bridge87SigningProviders,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { normalizeDevicePublicKeyBase64Url } from "../infra/device-identity.js";
import { verifyMlDsa87 } from "../infra/ml-dsa-87.js";
import { prepareIdentityKeySetLookup } from "./openclaw-id/device-token-binding.js";

/** The same complete body is constructed by the explicit client signer and Gateway. */
export async function buildGatewayBridge87Body(
  connect: ConnectParams,
  facts: {
    clawId: string;
    host: string;
    origin?: string;
    role?: string;
    scopes?: string[];
  },
) {
  const device = connect.device;
  const publicKey = device && normalizeDevicePublicKeyBase64Url(device.publicKey);
  if (!device || !publicKey) {
    throw new Error("bridge87 device identity is missing");
  }
  const auth = Object.fromEntries(
    Object.entries(connect.auth ?? {}).filter(([, value]) => typeof value === "string"),
  );
  return {
    claw_id: facts.clawId,
    audience: `openclaw-id:${facts.clawId}`,
    host: facts.host.toLowerCase(),
    origin: facts.origin ?? "",
    device_id: device.id,
    device_pub: formatEd25519PublicKey(base64urlToBytes(publicKey)),
    client_id: connect.client.id,
    client_mode: connect.client.mode,
    platform: normalizeDeviceMetadataForAuth(connect.client.platform),
    device_family: normalizeDeviceMetadataForAuth(connect.client.deviceFamily),
    role: facts.role ?? connect.role ?? "operator",
    scopes: facts.scopes ?? connect.scopes ?? [],
    signed_at: device.signedAt,
    nonce: device.nonce,
    credential_digest: await bridge87Digest(
      utf8(`openclaw/device-credentials/v4\0${canonicalize(auth)}`),
    ),
  };
}

/** Explicit central-client adapter; the selected platform owner supplies both signers. */
export function createGatewayBridge87DeviceAuth(input: {
  clawId: string;
  host: string;
  origin?: string;
  signers: Bridge87Signer[];
  providers: Bridge87SigningProviders;
}) {
  return async (connect: ConnectParams): Promise<string> =>
    signBridge87Envelope(
      "device-auth",
      await buildGatewayBridge87Body(connect, input),
      input.signers,
      input.providers,
      4,
    );
}

export type GatewayIdentityProfileCheck = {
  /** undefined means the caller must verify its existing v2/v3 signature. */
  version: "v4" | undefined;
  assertCurrent: () => void;
};

/** A bridge proof authenticates identity only. Existing pairing/role/scope owners still decide. */
export async function prepareGatewayIdentityProfile(
  connect: ConnectParams,
  facts: {
    host: string;
    origin?: string;
    role: string;
    scopes: string[];
  },
): Promise<GatewayIdentityProfileCheck | null> {
  try {
    const device = connect.device;
    if (!device) {
      return null;
    }
    const publicKey = normalizeDevicePublicKeyBase64Url(device.publicKey);
    if (!publicKey) {
      return null;
    }
    const devicePub = formatEd25519PublicKey(base64urlToBytes(publicKey));
    const lookup = await prepareIdentityKeySetLookup();
    const selected = lookup(devicePub);
    if (device.bridge87 === undefined) {
      const assertCurrent = () => {
        if (lookup(devicePub)?.binding?.floor === "bridge87") {
          throw new Error("bridge87 device-auth is required");
        }
      };
      assertCurrent();
      return { version: undefined, assertCurrent };
    }
    if (!selected?.binding || !selected.active) {
      return null;
    }
    const envelope = parseBridge87Envelope(device.bridge87, "device-auth", 4);
    if (
      bridge87Ed25519Signer(envelope) !== devicePub ||
      canonicalize(envelope.signers) !== canonicalize(selected.binding.signers)
    ) {
      return null;
    }
    const expected = await buildGatewayBridge87Body(connect, { ...facts, clawId: selected.clawId });
    if (
      canonicalize(envelope.body) !== canonicalize(expected) ||
      !(await verifyBridge87Envelope(envelope, verifyMlDsa87))
    ) {
      return null;
    }
    const assertCurrent = () => {
      const current = lookup(devicePub);
      if (
        !current?.active ||
        current.clawId !== selected.clawId ||
        current.binding?.digest !== selected.binding?.digest
      ) {
        throw new Error("bridge87 identity binding changed");
      }
    };
    assertCurrent();
    return { version: "v4", assertCurrent };
  } catch {
    return null;
  }
}
