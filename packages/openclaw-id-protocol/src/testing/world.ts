import { submitStatement } from "../authority/apply.js";
import { linkClaw, type AuthorityState, type Channel } from "../authority/state.js";
import { utf8 } from "../bytes.js";
import { ed25519SignerFromSeed, sha256, type StatementSigner } from "../crypto.js";
import {
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type KeyFingerprint,
} from "../keys.js";
import { deriveRootSigner } from "../kit.js";
import { signStatement } from "../statements/envelope.js";
import {
  OWNER_CAPABILITIES,
  ROOT_EPOCH,
  type MembershipTarget,
  type OwnerCapability,
  type RevocationKind,
  type SignedStatement,
} from "../statements/types.js";

export const WORLD_NOW = 1793318400;
export const WORLD_CLAW_ID = "c1a0c1a0c1a0c1a0c1a0c1a0c1a0c1a0";
export const WORLD_HOST = "studio-k7x2q.crabd.me";
export const WORLD_KIT_SECRET = new Uint8Array(16).fill(7);

export type WorldKey = { signer: StatementSigner; pub: Ed25519PublicKey; peer: IrohEndpointKey };

export async function worldKey(name: string): Promise<WorldKey> {
  const seed = (suffix: string) =>
    sha256(utf8(`openclaw-id-protocol/v1-draft/world/${name}${suffix}`));
  const signer = await ed25519SignerFromSeed(await seed(""));
  const peer = await ed25519SignerFromSeed(await seed("/peer"));
  return {
    signer,
    pub: formatEd25519PublicKey(signer.publicKey),
    peer: formatIrohEndpointKey(peer.publicKey),
  };
}

export function certBody(key: WorldKey, caps: OwnerCapability[] = [...OWNER_CAPABILITIES]) {
  return {
    device_pub: key.pub,
    peer_keys: [key.peer],
    label: "device",
    scope: "owner" as const,
    caps,
    issued_at: WORLD_NOW - 60,
    expires_at: null,
    root_epoch: ROOT_EPOCH,
  };
}

export async function signChange(
  state: AuthorityState,
  signer: StatementSigner,
  target: MembershipTarget,
  seq = state.seq + 1,
): Promise<SignedStatement<"MembershipChange">> {
  return signStatement(
    "MembershipChange",
    { claw_id: state.claw_id, seq, target, issued_at: WORLD_NOW - 10 },
    signer,
  );
}

export async function signRevocation(
  state: AuthorityState,
  signer: StatementSigner,
  target: KeyFingerprint,
  kind: RevocationKind = "owner_device",
  seq = state.seq,
): Promise<SignedStatement<"Revocation">> {
  return signStatement(
    "Revocation",
    {
      claw_id: state.claw_id,
      seq,
      target_fp: target,
      target_kind: kind,
      reason: "test",
      root_epoch: ROOT_EPOCH,
      issued_at: WORLD_NOW - 5,
    },
    signer,
  );
}

export async function mustApply(
  state: AuthorityState,
  statement: SignedStatement,
  channel: Channel,
): Promise<AuthorityState> {
  const result = await submitStatement(state, statement, { channel, now: WORLD_NOW });
  if (!result.ok) {
    throw new Error(`setup write refused: ${result.code} ${result.detail}`);
  }
  return result.state;
}

export async function buildWorld() {
  const root = await deriveRootSigner(WORLD_KIT_SECRET);
  const rootPub = formatEd25519PublicKey(root.publicKey);
  const [device1, device2, gateway, server, invitee, mallory] = await Promise.all(
    ["device-1", "device-2", "gateway", "server", "invitee", "mallory"].map((name) =>
      worldKey(name),
    ),
  );
  const linked = linkClaw({ claw_id: WORLD_CLAW_ID, root_pub: rootPub }, "local_operator");
  if (!linked.ok) {
    throw new Error("link failed");
  }
  const cert1 = await signStatement("OwnerDeviceCert", certBody(device1!), root);
  let state = await mustApply(
    linked.state,
    await signChange(linked.state, root, { op: "add_owner_device", cert: cert1 }),
    "local_operator",
  );
  const cert2 = await signStatement("OwnerDeviceCert", certBody(device2!), device1!.signer);
  state = await mustApply(
    state,
    await signChange(state, device1!.signer, { op: "add_owner_device", cert: cert2 }),
    "tunnel",
  );
  const binding = await signStatement(
    "ServerBinding",
    {
      claw_id: WORLD_CLAW_ID,
      hostname: WORLD_HOST,
      k_srv: server!.peer,
      k_gw: gateway!.pub,
      binding_seq: 1,
      root_epoch: ROOT_EPOCH,
      issued_at: WORLD_NOW - 60,
    },
    root,
  );
  return {
    root,
    rootPub,
    device1: device1!,
    device2: device2!,
    gateway: gateway!,
    server: server!,
    invitee: invitee!,
    mallory: mallory!,
    cert1,
    cert2,
    binding,
    state,
  };
}
