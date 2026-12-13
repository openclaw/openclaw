import {
  displayFingerprint,
  fingerprint,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type RebindPreparation,
  type SignedStatement,
} from "../../packages/openclaw-id-protocol/src/index.js";

export async function displayKey(key: Ed25519PublicKey | IrohEndpointKey): Promise<string> {
  return displayFingerprint(await fingerprint(key));
}

export async function describeRebind(
  prep: RebindPreparation,
  binding: SignedStatement<"ServerBinding">,
): Promise<string> {
  return [
    `Move ${prep.hostname} to new keys?`,
    `  Owner root:   ${await displayKey(prep.root_pub)} (matches your recovery kit)`,
    `  Binding:      ${prep.current.binding_seq} -> ${binding.body.binding_seq}`,
    `  Endpoint key: ${await displayKey(prep.current.k_srv)} -> ${await displayKey(prep.k_srv)}`,
    `  Gateway key:  ${await displayKey(prep.current.k_gw)} -> ${await displayKey(prep.k_gw)}`,
    "Signed-in devices, people, nodes and invites stay. Every connected device disconnects for a",
    "moment and reconnects by itself.",
  ].join("\n");
}
