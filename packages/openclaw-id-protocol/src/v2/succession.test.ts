import { describe, expect, it } from "vitest";
import {
  bytesToBase64url,
  formatEd25519PublicKey,
  generateEd25519Signer,
  parseClawSuccession,
  randomBytes,
  signClawSuccession,
  verifyClawSuccession,
  verifyPinnedClawSuccession,
  type ClawSuccessionBody,
  type SuccessionExpectation,
} from "../index.js";

const predecessorClawId = "a".repeat(32);
const successorClawId = "b".repeat(32);
const successorBindingDigest = bytesToBase64url(randomBytes(32));
const audience = "https://discovery.example.test";
const hostname = "studio-r7pd5.example.test";

async function fixture() {
  const gateway = await generateEd25519Signer();
  const gatewayKey = formatEd25519PublicKey(gateway.publicKey);
  const body: ClawSuccessionBody = {
    audience,
    hostname,
    predecessorClawId,
    predecessorBindingSeq: 3,
    successorClawId,
    successorBindingDigest,
  };
  const expected: SuccessionExpectation = {
    audience,
    predecessor: { clawId: predecessorClawId, hostname, bindingSeq: 3, gatewayKey },
    successorClawId,
    successorBindingDigest,
  };
  return { gateway, gatewayKey, body, expected, record: await signClawSuccession(body, gateway) };
}

describe("claw succession", () => {
  it("verifies a handover from the predecessor's current Gateway key to the confirmed successor", async () => {
    const { record, expected } = await fixture();
    expect(await verifyClawSuccession(structuredClone(record), expected)).toEqual(record);
  });

  it.each([
    ["another Discovery", { audience: "https://other.example.test" }],
    ["another address", { predecessor: { hostname: "other-r7pd5.example.test" } }],
    ["another predecessor", { predecessor: { clawId: "c".repeat(32) } }],
    ["an older binding", { predecessor: { bindingSeq: 4 } }],
    ["another successor", { successorClawId: "d".repeat(32) }],
    ["another confirmed binding", { successorBindingDigest: bytesToBase64url(randomBytes(32)) }],
  ])("refuses a handover meant for %s", async (_name, change) => {
    const { record, expected } = await fixture();
    const { predecessor, ...rest } = change as Partial<SuccessionExpectation> & {
      predecessor?: Partial<SuccessionExpectation["predecessor"]>;
    };
    const altered = {
      ...expected,
      ...rest,
      predecessor: { ...expected.predecessor, ...predecessor },
    };
    expect(await verifyClawSuccession(record, altered)).toBeNull();
  });

  it("refuses a handover signed by any key other than the predecessor's Gateway key", async () => {
    const { body, expected } = await fixture();
    const other = await generateEd25519Signer();
    const forged = await signClawSuccession(body, other);
    expect(await verifyClawSuccession(forged, expected)).toBeNull();
    expect(
      await verifyClawSuccession({ ...forged, signer: expected.predecessor.gatewayKey }, expected),
    ).toBeNull();
  });

  it("refuses a body changed after signing", async () => {
    const { record, expected } = await fixture();
    const tampered = { ...record, body: { ...record.body, predecessorBindingSeq: 4 } };
    expect(
      await verifyClawSuccession(tampered, {
        ...expected,
        predecessor: { ...expected.predecessor, bindingSeq: 4 },
      }),
    ).toBeNull();
  });

  it("rejects unknown fields and malformed values", async () => {
    const { record } = await fixture();
    expect(parseClawSuccession({ ...record, extra: true })).toBeNull();
    expect(parseClawSuccession({ ...record, body: { ...record.body, extra: true } })).toBeNull();
    expect(
      parseClawSuccession({ ...record, body: { ...record.body, audience: `${audience}/` } }),
    ).toBeNull();
    expect(
      parseClawSuccession({
        ...record,
        body: { ...record.body, successorClawId: predecessorClawId },
      }),
    ).toBeNull();
    expect(
      parseClawSuccession({ ...record, body: { ...record.body, predecessorBindingSeq: 0 } }),
    ).toBeNull();
    await expect(
      signClawSuccession({ ...record.body, hostname: "Not A Host" }, await generateEd25519Signer()),
    ).rejects.toThrow("Invalid claw succession");
  });

  it("returns null instead of throwing for non-canonical base64url", async () => {
    const { record, expected, gatewayKey } = await fixture();
    const signature = `${record.signature.slice(0, -1)}${record.signature.at(-1) === "B" ? "C" : "B"}`;
    const digest = `${successorBindingDigest.slice(0, -1)}${successorBindingDigest.at(-1) === "B" ? "C" : "B"}`;
    for (const altered of [
      { ...record, signature },
      { ...record, body: { ...record.body, successorBindingDigest: digest } },
    ]) {
      expect(parseClawSuccession(altered)).toBeNull();
      await expect(verifyClawSuccession(altered, expected)).resolves.toBeNull();
      await expect(
        verifyPinnedClawSuccession(altered, { clawId: predecessorClawId, gatewayKey }),
      ).resolves.toBeNull();
    }
  });

  it("lets a client pinning the predecessor key learn where the address went", async () => {
    const { record, gatewayKey } = await fixture();
    expect(
      await verifyPinnedClawSuccession(record, { clawId: predecessorClawId, gatewayKey }),
    ).toEqual(record.body);
    expect(
      await verifyPinnedClawSuccession(record, { clawId: "c".repeat(32), gatewayKey }),
    ).toBeNull();
    const other = formatEd25519PublicKey((await generateEd25519Signer()).publicKey);
    expect(
      await verifyPinnedClawSuccession(record, { clawId: predecessorClawId, gatewayKey: other }),
    ).toBeNull();
  });
});
