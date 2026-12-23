import { describe, it, expect } from "vitest";
import {
  createBrowserDevice,
  softwareMlDsa87,
  restoreBrowserDevice,
  nativeMlDsa87,
  verifyBrowserDeviceProof,
  browserDeviceSigningBytes,
  utf8,
  base64urlToBytes,
  verifyEd25519,
  type BrowserDeviceContext,
} from "../index.js";

const context: BrowserDeviceContext = {
  clawId: "claw-a",
  generation: "g1",
  role: "owner",
  purpose: "enroll",
  payload: utf8("challenge"),
};

describe("browser v2 device identity", () => {
  it("uses the same canonical transcript for both required signatures", async () => {
    const { signer, handles } = await createBrowserDevice(nativeMlDsa87);
    expect(handles.ed25519.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", handles.ed25519)).rejects.toThrow();
    const proof = await signer.sign(context);
    const keys = signer.keys;
    const bytes = utf8(
      `openclaw/browser-device/v2\0{"clawId":"claw-a","generation":"g1","keys":{"ed25519":"${keys.ed25519}","mlDsa87":"${keys.mlDsa87}"},"payload":"Y2hhbGxlbmdl","profile":"Ed25519+ML-DSA-87","purpose":"enroll","role":"owner","v":2}`,
    );
    expect(browserDeviceSigningBytes(keys, context)).toEqual(bytes);
    expect(
      await verifyEd25519(base64urlToBytes(keys.ed25519), bytes, base64urlToBytes(proof.ed25519)),
    ).toBe(true);
    expect(
      await nativeMlDsa87.verify(
        base64urlToBytes(keys.mlDsa87),
        bytes,
        base64urlToBytes(proof.mlDsa87),
      ),
    ).toBe(true);
    expect(await verifyBrowserDeviceProof(keys, context, proof, nativeMlDsa87)).toBe(true);
    for (const changed of [
      { role: "member" },
      { purpose: "statement" },
      { clawId: "other" },
      { generation: "g2" },
      { payload: utf8("other") },
    ] as const) {
      expect(
        await verifyBrowserDeviceProof(keys, { ...context, ...changed }, proof, nativeMlDsa87),
      ).toBe(false);
    }
  });
  it("rejects partial, mixed, alternate-profile and malformed proofs", async () => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const other = await createBrowserDevice(nativeMlDsa87);
    const a = await signer.sign(context);
    const b = await other.signer.sign(context);
    const c = await signer.sign({ ...context, purpose: "channel" });
    for (const bad of [
      null,
      { ed25519: a.ed25519 },
      { mlDsa87: a.mlDsa87 },
      { ...a, profile: "Ed25519" },
      { ...a, ed25519: b.ed25519 },
      { ...a, mlDsa87: b.mlDsa87 },
      { ...a, mlDsa87: c.mlDsa87 },
      { ...a, ed25519: a.ed25519 + "=" },
    ]) {
      expect(await verifyBrowserDeviceProof(signer.keys, context, bad, nativeMlDsa87)).toBe(false);
    }
    expect(
      await verifyBrowserDeviceProof(signer.keys, context, a, {
        async verify() {
          throw new Error("unavailable");
        },
      }),
    ).toBe(false);
  });
  it("resumes the enrolled pair after structured clone and refuses swapped or lost handles", async () => {
    const { signer, handles } = await createBrowserDevice(nativeMlDsa87);
    const other = await createBrowserDevice(nativeMlDsa87);
    const restored = await restoreBrowserDevice(
      signer.keys,
      structuredClone(handles),
      nativeMlDsa87,
    );
    expect(
      await verifyBrowserDeviceProof(
        signer.keys,
        context,
        await restored.sign(context),
        nativeMlDsa87,
      ),
    ).toBe(true);
    for (const wrong of [
      { ...handles, ed25519: other.handles.ed25519 },
      { ...handles, mlDsa87: other.handles.mlDsa87 },
    ]) {
      await expect(restoreBrowserDevice(signer.keys, wrong, nativeMlDsa87)).rejects.toThrow(
        "do not match",
      );
    }
    const extractable = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("privateKey" in extractable)) {
      throw new Error("Expected key pair");
    }
    await expect(
      restoreBrowserDevice(
        signer.keys,
        { ...handles, ed25519: extractable.privateKey },
        nativeMlDsa87,
      ),
    ).rejects.toThrow("original key handles");
    await expect(
      restoreBrowserDevice(
        signer.keys,
        { ...handles, mlDsa87: undefined },
        {
          ...nativeMlDsa87,
          async sign() {
            throw new Error("missing");
          },
        },
      ),
    ).rejects.toThrow("original key handles");
  });

  it("does not issue a partial proof when the provider becomes unavailable", async () => {
    const provider = { ...nativeMlDsa87 };
    const { signer } = await createBrowserDevice(provider);
    provider.sign = async () => {
      throw new Error("unavailable");
    };
    await expect(signer.sign(context)).rejects.toThrow("unavailable");
  });

  it("encrypts software handles, clears temporary key bytes and detects damaged storage", async () => {
    const secretKey = new Uint8Array(4896).fill(7);
    let signingKey: Uint8Array | undefined;
    const provider = softwareMlDsa87({
      keygen: () => ({ publicKey: new Uint8Array(2592), secretKey }),
      sign(_message, key) {
        signingKey = key;
        expect(key[0]).toBe(7);
        throw new Error("signing failed");
      },
      verify: () => false,
    });
    const { handle } = await provider.generate();
    expect(handle.wrappingKey.extractable).toBe(false);
    expect(secretKey.every((value) => value === 0)).toBe(true);
    const restored = structuredClone(handle);
    await expect(provider.sign(restored, context.payload)).rejects.toThrow("signing failed");
    expect(signingKey?.every((value) => value === 0)).toBe(true);
    new Uint8Array(restored.ciphertext).fill(0);
    await expect(provider.sign(restored, context.payload)).rejects.toMatchObject({
      name: "OperationError",
    });
  });
});
