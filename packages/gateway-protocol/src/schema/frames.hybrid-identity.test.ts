import { expect, it } from "vitest";
import { validateConnectParams } from "../validator-registry.js";

it("admits bounded hybrid identity device proofs through the compiled connect validator", () => {
  const connect = {
    minProtocol: 1,
    maxProtocol: 1,
    client: { id: "test", version: "1.0.0", platform: "test", mode: "test" },
    device: {
      id: "existing-device",
      publicKey: "existing-public-key",
      signature: "legacy-signature",
      signedAt: 1,
      nonce: "challenge",
    },
  };
  expect(validateConnectParams(connect)).toBe(true);
  expect(
    validateConnectParams({
      ...connect,
      device: { ...connect.device, hybridIdentity: "b".repeat(65536) },
    }),
  ).toBe(true);
  for (const hybridIdentity of ["", "b".repeat(65537), null, {}]) {
    expect(
      validateConnectParams({ ...connect, device: { ...connect.device, hybridIdentity } }),
    ).toBe(false);
  }
  expect(
    validateConnectParams({
      ...connect,
      device: { ...connect.device, hybridIdentity: "proof", fallback: true },
    }),
  ).toBe(false);
});
