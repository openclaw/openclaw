import { expect, it } from "vitest";
import { validateConnectParams } from "../validator-registry.js";

it("admits bounded bridge87 device proofs through the compiled connect validator", () => {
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
      device: { ...connect.device, bridge87: "b".repeat(65536) },
    }),
  ).toBe(true);
  for (const bridge87 of ["", "b".repeat(65537), null, {}]) {
    expect(validateConnectParams({ ...connect, device: { ...connect.device, bridge87 } })).toBe(
      false,
    );
  }
  expect(
    validateConnectParams({
      ...connect,
      device: { ...connect.device, bridge87: "proof", fallback: true },
    }),
  ).toBe(false);
});
