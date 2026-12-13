import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatEd25519PublicKey,
  generateEd25519Signer,
  hasValidSignature,
  signStatement,
  type SignedStatement,
  type StatementSigner,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { signAsOwner } from "./owner-signing.ts";
import type { Link } from "./types.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function storeDeviceKey(clawId: string): Promise<StatementSigner> {
  vi.stubGlobal("indexedDB", new IDBFactory());
  return await ensureOwnerDeviceSigner(clawId);
}

function cert(
  device: StatementSigner,
  issuer: StatementSigner,
): Promise<SignedStatement<"OwnerDeviceCert">> {
  return signStatement(
    "OwnerDeviceCert",
    {
      device_pub: formatEd25519PublicKey(device.publicKey),
      peer_keys: [],
      label: "test",
      caps: ["owner"],
      root_epoch: 1,
      issued_at: 1,
    } as never,
    issuer,
  );
}

describe("signAsOwner", () => {
  it("signs as this browser's listed device, with no certificate chain", async () => {
    const first = await generateEd25519Signer();
    const second = await storeDeviceKey("claw");
    const secondCert = await cert(second, first);
    const link = {
      clawId: "claw",
      ownerDevices: [{ devicePub: formatEd25519PublicKey(second.publicKey), cert: secondCert }],
    } as unknown as Link;

    const statement = await signAsOwner(link, "Revocation", {
      target_fp: "fp",
      target_kind: "member",
      reason: "test",
      root_epoch: 1,
      issued_at: 1,
    } as never);

    expect(statement.signer).toBe(formatEd25519PublicKey(second.publicKey));
    expect(statement).not.toHaveProperty("chain");
    await expect(hasValidSignature(statement)).resolves.toBe(true);
  });
});

it("rejects undefined and unusable invite roles before submission", async () => {
  const { createInvite } = await import("./invites.ts");
  const clawId = "c".repeat(32);
  const signer = await storeDeviceKey(clawId);
  const link: Link = {
    linked: true,
    clawId,
    seq: 7,
    ownerDevices: [
      {
        devicePub: formatEd25519PublicKey(signer.publicKey),
        label: "Browser",
        peerKeys: [],
        cert: {},
      },
    ],
    roles: [
      { name: "viewer", defined: true, sessions: "view", requiresSandbox: false, admin: false },
      {
        name: "Research Team",
        defined: true,
        sessions: "view",
        requiresSandbox: false,
        admin: false,
      },
    ],
  };
  const request = vi.fn();
  await expect(
    createInvite(
      request,
      link,
      "person@example.test",
      "deleted",
      false,
      undefined,
      "wss://gateway.example.test",
    ),
  ).rejects.toMatchObject({ code: "role_undefined" });
  await expect(
    createInvite(
      request,
      link,
      "person@example.test",
      "Research Team",
      false,
      undefined,
      "wss://gateway.example.test",
    ),
  ).rejects.toMatchObject({ code: "role_invalid" });
  expect(request).not.toHaveBeenCalled();
});
