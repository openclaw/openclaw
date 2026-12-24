import { describe, expect, it } from "vitest";
import fixture from "../../fixtures/v2/retirement.json" with { type: "json" };
import {
  verifyClawUnlinkForPin,
  verifyPinnedClawSuccession,
  type ClawPin,
  type SignedStatement,
} from "../index.js";
import { buildRetirementVectors } from "./succession-vectors.js";

type Refusal = { error: { code: string; unlink?: unknown; succession?: unknown } };

describe("retirement vectors", () => {
  it("match the checked-in fixture native clients read", async () => {
    expect(structuredClone(await buildRetirementVectors())).toEqual(fixture);
  });

  it("verify as a pinned client is expected to read them", async () => {
    const { pin, cases } = await buildRetirementVectors();
    const clawPin: ClawPin = {
      claw_id: pin.clawId,
      root_fp: `fp:${"0".repeat(64)}`,
      binding_seq: pin.bindingSeq,
      k_gw: pin.gatewayKey,
    };
    for (const { name, response, expected } of cases) {
      const { error } = response as Refusal;
      const check =
        error.code === "unlinked" && error.unlink
          ? await verifyClawUnlinkForPin(error.unlink as SignedStatement<"ClawUnlink">, clawPin)
          : null;
      let result: unknown = "unverified";
      if (check?.ok && error.succession === undefined) {
        result = "unlinked";
      } else if (check?.ok) {
        const body = await verifyPinnedClawSuccession(error.succession, pin);
        if (
          body?.audience === pin.audience &&
          body.hostname === pin.hostname &&
          body.predecessorBindingSeq === check.unlink.binding_seq
        ) {
          result = { successorClawId: body.successorClawId };
        }
      }
      expect(result, name).toEqual(expected);
    }
  });
});
