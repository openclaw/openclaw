import { expect, it } from "vitest";
import {
  assertGatewayRestartCandidateAuth,
  isGatewayEffectiveConfigConflictError,
} from "./server-runtime-config.js";

it("refuses a restart to LAN with auth off before saving the candidate", async () => {
  const saved = { gateway: { bind: "loopback", auth: { mode: "none" } } } as const;
  const cfg = { gateway: { ...saved.gateway, bind: "lan" } } as const;
  const error = await assertGatewayRestartCandidateAuth({ cfg }).catch((err: unknown) => err);
  expect(isGatewayEffectiveConfigConflictError(error)).toBe(true);
  expect(error).toMatchObject({
    message: expect.stringContaining("gateway.bind=lan needs Gateway auth"),
  });
  await expect(assertGatewayRestartCandidateAuth({ cfg: saved })).resolves.toBeUndefined();
});

it("checks the effective restart auth override", async () => {
  const cfg = { gateway: { bind: "lan", auth: { mode: "token" } } } as const;
  await expect(assertGatewayRestartCandidateAuth({ cfg, auth: { mode: "none" } })).rejects.toThrow(
    "gateway.bind=lan needs Gateway auth",
  );
  await expect(assertGatewayRestartCandidateAuth({ cfg })).resolves.toBeUndefined();
});
