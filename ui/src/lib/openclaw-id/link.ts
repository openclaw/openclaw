import {
  deriveRootSigner,
  displayFingerprint,
  encodeKit,
  fingerprint,
  formatEd25519PublicKey,
  generateKitSecret,
  OWNER_CAPABILITIES,
  ROOT_EPOCH,
  signStatement,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type SignedStatement,
  type StatementSigner,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";

export type OpenClawIdLinkPreparation = {
  claw_id: string;
  hostname: string;
  k_srv: IrohEndpointKey;
  k_gw: Ed25519PublicKey;
  binding_seq: 1;
  root_epoch: typeof ROOT_EPOCH;
};

export type OpenClawIdKit = {
  text: string;
  rootFingerprint: string;
  rootPub: Ed25519PublicKey;
};

export type OpenClawIdLinkStatements = {
  rootPub: Ed25519PublicKey;
  ownerDevice: SignedStatement<"MembershipChange">;
  binding: SignedStatement<"ServerBinding">;
};

export function createOpenClawIdCeremony() {
  let secret: Uint8Array | undefined;
  let root: StatementSigner | undefined;
  let creating: Promise<OpenClawIdKit> | undefined;

  const generate = async (): Promise<OpenClawIdKit> => {
    const nextSecret = generateKitSecret();
    const nextRoot = await deriveRootSigner(nextSecret);
    const rootPub = formatEd25519PublicKey(nextRoot.publicKey);
    const kit = {
      text: await encodeKit(nextSecret),
      rootFingerprint: displayFingerprint(await fingerprint(rootPub)),
      rootPub,
    };
    secret?.fill(0);
    secret = nextSecret;
    root = nextRoot;
    return kit;
  };

  return {
    async createKit(): Promise<OpenClawIdKit> {
      creating ??= generate().finally(() => {
        creating = undefined;
      });
      return await creating;
    },

    async sign(
      prep: OpenClawIdLinkPreparation,
      device: StatementSigner,
      deviceLabel: string,
    ): Promise<OpenClawIdLinkStatements> {
      if (!root) {
        throw new Error("create the recovery kit first");
      }
      const now = Math.floor(Date.now() / 1000);
      const cert = await signStatement(
        "OwnerDeviceCert",
        {
          device_pub: formatEd25519PublicKey(device.publicKey),
          peer_keys: [],
          label: deviceLabel,
          scope: "owner",
          caps: [...OWNER_CAPABILITIES],
          issued_at: now,
          expires_at: null,
          root_epoch: ROOT_EPOCH,
        },
        root,
      );
      const ownerDevice = await signStatement(
        "MembershipChange",
        { claw_id: prep.claw_id, seq: 1, target: { op: "add_owner_device", cert }, issued_at: now },
        root,
      );
      const binding = await signStatement(
        "ServerBinding",
        {
          claw_id: prep.claw_id,
          hostname: prep.hostname,
          k_srv: prep.k_srv,
          k_gw: prep.k_gw,
          binding_seq: prep.binding_seq,
          root_epoch: ROOT_EPOCH,
          issued_at: now,
        },
        root,
      );
      return { rootPub: formatEd25519PublicKey(root.publicKey), ownerDevice, binding };
    },

    discard(): void {
      secret?.fill(0);
      secret = undefined;
      root = undefined;
    },
  };
}

export function linkCodePageUrl(loaderDomain: string): string {
  return `https://claws.${loaderDomain}/link`;
}
