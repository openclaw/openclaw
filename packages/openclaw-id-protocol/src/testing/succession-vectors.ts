import { bytesToBase64url, utf8 } from "../bytes.js";
import { ed25519SignerFromSeed, sha256, type StatementSigner } from "../crypto.js";
import { formatEd25519PublicKey, type Ed25519PublicKey } from "../keys.js";
import { signStatement } from "../statements/envelope.js";
import { signClawSuccession, type ClawSuccessionBody } from "../v2/succession.js";

export type RetirementVector = {
  name: string;
  /** The body of Discovery's 410. */
  response: unknown;
  expected: "unlinked" | "unverified" | { successorClawId: string };
};

export type RetirementVectors = {
  description: string;
  pin: {
    audience: string;
    hostname: string;
    clawId: string;
    bindingSeq: number;
    gatewayKey: Ed25519PublicKey;
  };
  cases: RetirementVector[];
};

const PREDECESSOR = "0123456789abcdef0123456789abcdef";
const SUCCESSOR = "b".repeat(32);

async function signer(name: string): Promise<StatementSigner> {
  return ed25519SignerFromSeed(await sha256(utf8(`openclaw-id-protocol/retirement-seed/${name}`)));
}

/** Discovery 410 bodies as a client that pinned the predecessor's Gateway key receives them. */
export async function buildRetirementVectors(): Promise<RetirementVectors> {
  const gateway = await signer("gateway");
  const mallory = await signer("mallory");
  const body: ClawSuccessionBody = {
    audience: "https://discovery.example.test",
    hostname: "studio-r7pd5.example.test",
    predecessorClawId: PREDECESSOR,
    predecessorBindingSeq: 3,
    successorClawId: SUCCESSOR,
    successorBindingDigest: bytesToBase64url(new Uint8Array(32).fill(7)),
  };
  const unlink = (change: { claw_id?: string; binding_seq?: number } = {}, key = gateway) =>
    signStatement("ClawUnlink", { claw_id: PREDECESSOR, binding_seq: 3, ...change }, key);
  const succession = (change: Partial<ClawSuccessionBody> = {}, key = gateway) =>
    signClawSuccession({ ...body, ...change }, key);
  const refusal = (details: Record<string, unknown>, code = "unlinked") => ({
    error: { code, message: "this claw was unlinked by its owner", ...details },
  });
  const genuineUnlink = await unlink();
  const genuine = await succession();
  const forged = await succession({}, mallory);
  const unverified = (name: string, response: unknown): RetirementVector => ({
    name,
    response,
    expected: "unverified",
  });
  const refusedSuccession = (name: string, record: unknown) =>
    unverified(name, refusal({ unlink: genuineUnlink, succession: record }));
  return {
    description: "Synthetic Discovery 410 bodies for a client pinning the predecessor claw.",
    pin: {
      audience: body.audience,
      hostname: body.hostname,
      clawId: PREDECESSOR,
      bindingSeq: 3,
      gatewayKey: formatEd25519PublicKey(gateway.publicKey),
    },
    cases: [
      {
        name: "upgraded",
        response: refusal({ unlink: genuineUnlink, succession: genuine }),
        expected: { successorClawId: SUCCESSOR },
      },
      {
        name: "upgraded at a later binding than the pin has seen",
        response: refusal({
          unlink: await unlink({ binding_seq: 4 }),
          succession: await succession({ predecessorBindingSeq: 4 }),
        }),
        expected: { successorClawId: SUCCESSOR },
      },
      { name: "unlinked", response: refusal({ unlink: genuineUnlink }), expected: "unlinked" },
      refusedSuccession("tampered succession", {
        ...genuine,
        body: { ...genuine.body, successorClawId: "c".repeat(32) },
      }),
      refusedSuccession(
        "succession for another hostname",
        await succession({ hostname: "other-r7pd5.example.test" }),
      ),
      refusedSuccession(
        "succession for another predecessor",
        await succession({ predecessorClawId: "f".repeat(32) }),
      ),
      refusedSuccession("succession from another signer", forged),
      refusedSuccession("succession claiming the pinned signer", {
        ...forged,
        signer: genuine.signer,
      }),
      refusedSuccession(
        "succession for another Discovery",
        await succession({ audience: "https://other.example.test" }),
      ),
      refusedSuccession(
        "succession at another binding than its unlink",
        await succession({ predecessorBindingSeq: 4 }),
      ),
      refusedSuccession("succession with an unknown field", { ...genuine, extra: true }),
      unverified("succession without an unlink", refusal({ succession: genuine })),
      unverified(
        "unlink from another signer",
        refusal({ unlink: await unlink({}, mallory), succession: genuine }),
      ),
      unverified(
        "unlink for another claw",
        refusal({ unlink: await unlink({ claw_id: "f".repeat(32) }) }),
      ),
      unverified(
        "unlink older than the pin",
        refusal({ unlink: await unlink({ binding_seq: 2 }) }),
      ),
      unverified("another refusal code", refusal({ unlink: genuineUnlink }, "key_revoked")),
      unverified("no signed evidence", refusal({})),
    ],
  };
}
