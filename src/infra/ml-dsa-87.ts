import { createPublicKey, verify } from "node:crypto";
import type { MlDsa87Verifier } from "../../packages/openclaw-id-protocol/src/hybrid-identity.js";

// id-ml-dsa-87 (2.16.840.1.101.3.4.3.19), absent parameters, 2592-byte public key.
const ML_DSA_87_SPKI_PREFIX = Buffer.from("30820a32300b060960864801650304031303820a2100", "hex");

/** Pure ML-DSA-87, empty context, through the maintained Node/OpenSSL provider. */
export const verifyMlDsa87: MlDsa87Verifier = async (publicKey, message, signature) => {
  if (publicKey.length !== 2592 || signature.length !== 4627) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ML_DSA_87_SPKI_PREFIX, publicKey]),
      format: "der",
      type: "spki",
    });
    return key.asymmetricKeyType === "ml-dsa-87" && verify(null, message, key, signature);
  } catch {
    return false;
  }
};

/** Evaluation writes are explicit; persisted floors remain enforced when this is off. */
export const isHybridIdentityEvaluationEnabled = (): boolean =>
  process.env.OPENCLAW_HYBRID_IDENTITY_EVALUATION === "1";
