import { base64urlToBytes, bytesToBase64url, concatBytes, utf8, type Bytes } from "../bytes.js";
import { randomBytes, sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import { isIrohEndpointKey, type IrohEndpointKey } from "../keys.js";
import type { ClawBinding } from "./binding.js";
import {
  verifyBrowserDeviceProof,
  type BrowserDeviceContext,
  type BrowserDeviceKeys,
  type MlDsa87Verifier,
} from "./browser-device.js";
import type { DiscoveryRouteCheckpoint } from "./discovery-projection.js";
import { checkPinnedBinding } from "./grant-publication.js";
import { digest, validateSigningKey } from "./ownership.js";

export const BROWSER_CHANNEL_ALPN = "openclaw/tunnel/2";
const NONCE = 32;
const ED = 64;
const PQ = 4627;
export type BrowserChannel = Readonly<{
  binding: ClawBinding;
  bindingDigest: string;
  route: { serverKey: IrohEndpointKey; checkpoint: DiscoveryRouteCheckpoint };
  clientKey: IrohEndpointKey;
  serverKey: IrohEndpointKey;
  channelBinding: Bytes;
  keys: BrowserDeviceKeys;
  role: "owner" | "member" | "node";
  grantId: string;
  scopeDigest: string;
}>;
function requireProof(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error("Invalid OpenClaw ID browser channel proof");
  }
}
async function channel(input: BrowserChannel) {
  const { bindingDigest, clientKey, serverKey, role, grantId, scopeDigest } = input;
  const binding = { ...input.binding };
  const { clawId, generation, gatewayKey } = binding;
  const { revision, routeDigest, bindingDigest: routeBinding } = input.route.checkpoint;
  const keys = { ed25519: input.keys.ed25519, mlDsa87: input.keys.mlDsa87 };
  requireProof(
    input.channelBinding.length === NONCE &&
      isIrohEndpointKey(clientKey) &&
      isIrohEndpointKey(serverKey) &&
      clientKey !== serverKey &&
      input.route.serverKey === serverKey &&
      routeBinding === bindingDigest &&
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      grantId.trim() &&
      grantId.length <= 256 &&
      (role === "owner" || role === "member" || role === "node"),
  );
  digest(routeDigest);
  digest(scopeDigest);
  digest(keys.ed25519);
  validateSigningKey(keys.mlDsa87);
  const connection = bytesToBase64url(input.channelBinding);
  await checkPinnedBinding(binding, bindingDigest);
  const transcript = (hello: Bytes, challenge: Bytes) => {
    const body = canonicalize({
      v: 2,
      alpn: BROWSER_CHANNEL_ALPN,
      profile: "Ed25519+ML-DSA-87",
      clawId,
      generation,
      bindingDigest,
      routeDigest,
      revision,
      clientKey,
      serverKey,
      role,
      grantId,
      scopeDigest,
      keys,
      connection,
      clientChallenge: bytesToBase64url(hello),
      gatewayChallenge: bytesToBase64url(challenge),
    });
    return {
      gateway: utf8(`openclaw/gateway-channel/v2\0${body}`),
      device: {
        clawId,
        generation,
        role,
        purpose: "channel",
        payload: utf8(body),
      } satisfies BrowserDeviceContext,
      accepted: async (proof: Bytes) =>
        concatBytes(utf8(`openclaw/channel-accepted/v2\0${body}\0`), await sha256(proof)),
    };
  };
  return { transcript, publicKey: base64urlToBytes(gatewayKey), keys };
}

export async function beginBrowserChannel(
  input: BrowserChannel,
  verifier: MlDsa87Verifier,
  sign: (context: BrowserDeviceContext) => Promise<{ ed25519: string; mlDsa87: string }>,
) {
  const { transcript, publicKey } = await channel(input);
  const hello = randomBytes(NONCE);
  let started = false;
  let expected: Bytes | undefined;
  return {
    hello: hello.slice(),
    async respond(frame: Bytes) {
      requireProof(!started);
      started = true;
      requireProof(frame.length === NONCE + PQ);
      const plan = transcript(hello, frame.slice(0, NONCE));
      requireProof(await verifier.verify(publicKey, plan.gateway, frame.slice(NONCE)));
      const proof = await sign(plan.device);
      const ed = base64urlToBytes(proof.ed25519),
        pq = base64urlToBytes(proof.mlDsa87);
      requireProof(ed.length === ED && pq.length === PQ);
      const result = concatBytes(ed, pq);
      expected = await plan.accepted(result);
      return result;
    },
    async accept(frame: Bytes) {
      const message = expected;
      expected = undefined;
      return Boolean(
        message && frame.length === PQ && (await verifier.verify(publicKey, message, frame)),
      );
    },
  };
}

export async function answerBrowserChannel(
  input: BrowserChannel,
  hello: Bytes,
  sign: (message: Bytes) => Promise<Bytes>,
  verifier: MlDsa87Verifier,
) {
  requireProof(hello.length === NONCE);
  const first = hello.slice();
  const { transcript, keys } = await channel(input);
  const nonce = randomBytes(NONCE);
  const plan = transcript(first, nonce);
  const signature = await sign(plan.gateway);
  requireProof(signature.length === PQ);
  let finished = false;
  return {
    challenge: concatBytes(nonce, signature),
    async finish(frame: Bytes, admit: () => boolean) {
      requireProof(!finished);
      finished = true;
      requireProof(frame.length === ED + PQ);
      const proof = frame.slice();
      requireProof(
        await verifyBrowserDeviceProof(
          keys,
          plan.device,
          {
            ed25519: bytesToBase64url(proof.subarray(0, ED)),
            mlDsa87: bytesToBase64url(proof.subarray(ED)),
          },
          verifier,
        ),
      );
      const message = await plan.accepted(proof);
      requireProof(admit());
      const receipt = await sign(message);
      requireProof(receipt.length === PQ && admit());
      return receipt;
    },
  };
}
