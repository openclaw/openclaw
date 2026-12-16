/* @vitest-environment jsdom */
import { createHash } from "node:crypto";
import { verifyAsync } from "@noble/ed25519";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { loadOrCreateDeviceIdentity, signDevicePayload } from "./index.ts";

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

describe("device identity on an insecure context", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("crypto", {
      getRandomValues: (array: Uint8Array) => {
        for (let i = 0; i < array.length; i += 1) {
          array[i] = (i * 37 + 11) % 256;
        }
        return array;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("mints, persists, and signs a device identity without crypto.subtle", async () => {
    expect(globalThis.crypto.subtle).toBeUndefined();

    const identity = await loadOrCreateDeviceIdentity();
    expect(identity.deviceId).toBe(
      createHash("sha256").update(base64UrlDecode(identity.publicKey)).digest("hex"),
    );

    const reloaded = await loadOrCreateDeviceIdentity();
    expect(reloaded.deviceId).toBe(identity.deviceId);

    const payload = "insecure-context-payload";
    const signature = await signDevicePayload(identity.privateKey, payload);
    await expect(
      verifyAsync(
        base64UrlDecode(signature),
        new TextEncoder().encode(payload),
        base64UrlDecode(identity.publicKey),
      ),
    ).resolves.toBe(true);
  });

  it("keeps one stable identity per page lifetime when storage is blocked", async () => {
    let draw = 0;
    vi.stubGlobal("crypto", {
      getRandomValues: (array: Uint8Array) => {
        draw += 1;
        for (let i = 0; i < array.length; i += 1) {
          array[i] = (i * 37 + draw) % 256;
        }
        return array;
      },
    });
    vi.stubGlobal("localStorage", undefined);
    vi.resetModules();
    const cold = await import("./index.ts");

    const first = await cold.loadOrCreateDeviceIdentity();
    const second = await cold.loadOrCreateDeviceIdentity();
    expect(first.deviceId).toMatch(/^[0-9a-f]{64}$/);
    expect(second.deviceId).toBe(first.deviceId);
  });

  it("still mints an identity when the store rejects writes", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
    });
    vi.resetModules();
    const cold = await import("./index.ts");

    const identity = await cold.loadOrCreateDeviceIdentity();
    expect(identity.deviceId).toMatch(/^[0-9a-f]{64}$/);
  });
});
