import assert from "node:assert/strict";
import { beforeEach, expect, it } from "vitest";
import {
  createSigningKey,
  signCatalogEnvelope,
  legacyCatalogEnvelope,
} from "./official-external-catalog-signing.test-support.js";
import { verifyOfficialExternalPluginCatalogSignedEnvelope } from "./official-external-plugin-catalog-envelope.js";
import type { OfficialExternalPluginCatalogFeed } from "./official-external-plugin-catalog.types.js";

type SigningKey = ReturnType<typeof createSigningKey>;

const feed: OfficialExternalPluginCatalogFeed = {
  schemaVersion: 2,
  id: "clawhub-official",
  generatedAt: "2026-06-30T00:00:00.000Z",
  sequence: 42,
  entries: [],
};

function expectVerification(
  envelope: unknown,
  expected: object | string,
  keys: SigningKey[] = [key],
  options: { threshold?: number; allowLegacyBetaEnvelope?: boolean } = {},
) {
  expect(
    verifyOfficialExternalPluginCatalogSignedEnvelope(envelope, {
      trustedKeys: keys.map((key) => ({
        keyId: key.keyId,
        publicKey: key.publicKey.export({ type: "spki", format: "pem" }),
      })),
      ...options,
    }),
  ).toMatchObject(typeof expected === "string" ? { ok: false, error: expected } : expected);
}

const sign = (keys = [key], body: unknown = feed, type?: string) =>
  signCatalogEnvelope(body, keys, type);

let key: SigningKey;
let envelope: ReturnType<typeof sign>;
beforeEach(() => {
  key = createSigningKey("catalog-root");
  envelope = sign();
});

const trustedFirst = createSigningKey("trusted-first");
const trustedSecond = createSigningKey("trusted-second");
const untrusted = createSigningKey("untrusted");
const signingKeys = [trustedFirst, trustedSecond, untrusted];
const signerOrders: SigningKey[][] = [];
for (const first of signingKeys) {
  signerOrders.push([first]);
  for (const second of signingKeys) {
    if (first === second) {
      continue;
    }
    signerOrders.push([first, second]);
    const third = signingKeys.find((candidate) => candidate !== first && candidate !== second);
    assert(third);
    signerOrders.push([first, second, third]);
  }
}

it.each(
  signerOrders.flatMap((signers) =>
    [1, 2].map((threshold) => ({
      signers,
      threshold,
      order: signers.map(({ keyId }) => keyId).join(","),
    })),
  ),
)("verifies standard DSSE signers $order at threshold $threshold", ({ signers, threshold }) => {
  const signed = sign(signers);
  const result = verifyOfficialExternalPluginCatalogSignedEnvelope(
    {
      ...signed,
      extension: { publisher: "fixture" },
      signatures: signed.signatures.map(({ keyid, sig }) => ({ keyid, sig, extension: "ignored" })),
    },
    {
      trustedKeys: [trustedFirst, trustedSecond].map(({ keyId, publicKey }) => ({
        keyId,
        publicKey: publicKey.export({ type: "spki", format: "pem" }),
      })),
      threshold,
    },
  );
  const trusted = signers.filter((signer) => signer !== untrusted);
  if (trusted.length < threshold) {
    expect(result).toMatchObject({
      ok: false,
      error: trusted.length === 0 ? "missing-trust-key" : "invalid-signature",
    });
    return;
  }
  expect(result).toEqual({
    ok: true,
    feed,
    signedBy: trusted[0]!.keyId,
    ...(threshold > 1
      ? {
          signedByKeyIds: trusted.slice(0, threshold).map(({ keyId }) => keyId),
          signatureCount: threshold,
          threshold,
        }
      : {}),
  });
});

it("does not count duplicate trusted key material toward a signature threshold", () => {
  const first = createSigningKey("first");
  const duplicate = { ...first, keyId: "duplicate-material" };
  expectVerification(sign([first, duplicate]), "invalid-signature", [first, duplicate], {
    threshold: 2,
  });
});

it("rejects payload bytes changed after signing", () => {
  envelope.payload = Buffer.from(JSON.stringify({ ...feed, sequence: 43 }), "utf8").toString(
    "base64url",
  );
  expectVerification(envelope, "invalid-signature");
});

it("distinguishes unknown keys from invalid trusted signatures", () => {
  const signer = createSigningKey("signer");
  const other = createSigningKey("other");
  const signed = sign([signer]);
  expectVerification(signed, "missing-trust-key", [other]);
  expectVerification(signed, "invalid-signature", [{ ...other, keyId: signer.keyId }]);
});

it.each([
  ["duplicate keys", () => [envelope.signatures[0], envelope.signatures[0]]],
  [
    "excess signatures",
    () => Array.from({ length: 17 }, (_, i) => ({ ...envelope.signatures[0], keyid: `key-${i}` })),
  ],
  ["missing key id", () => [{ sig: envelope.signatures[0]!.sig }]],
  ["empty signatures", () => []],
] as const)("rejects %s before verification", (_name, signatures) => {
  expectVerification({ ...envelope, signatures: signatures() }, "invalid-envelope");
});

it("rejects unsupported payload types and signed invalid feeds", () => {
  expectVerification(sign(undefined, feed, "example.unsupported"), "unsupported-payload");
  expectVerification(sign(undefined, { entries: [] }), {
    ok: false,
    error: "invalid-payload",
    authenticatedPayload: { entries: [] },
  });
});

it("accepts beta legacy field names only for persisted snapshots", () => {
  const signature = envelope.signatures[0];
  assert(signature);
  const legacyEnvelope = legacyCatalogEnvelope(envelope);
  expectVerification(legacyEnvelope, "invalid-envelope");
  expectVerification(legacyEnvelope, { ok: true, signedBy: key.keyId }, [key], {
    allowLegacyBetaEnvelope: true,
  });
  const mixedEnvelope = {
    ...envelope,
    schemaVersion: 1,
    signatures: [signature, legacyEnvelope.signatures[0]],
  };
  expectVerification(mixedEnvelope, "invalid-envelope");
  expectVerification(mixedEnvelope, "invalid-envelope", [key], { allowLegacyBetaEnvelope: true });
});
