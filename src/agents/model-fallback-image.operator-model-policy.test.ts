import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { runWithImageModelFallback } from "./model-fallback-image.js";
import { prepareOperatorModelPolicy } from "./operator-model-policy.js";

const cfg: OpenClawConfig = {
  plugins: { enabled: false },
  agents: {
    entries: { main: {} },
    defaults: {
      model: "test-provider/allowed",
      models: { "test-provider/blocked": { alias: "blocked-alias" } },
      imageModel: {
        primary: "test-provider/blocked",
        fallbacks: ["test-provider/allowed", "test-provider/also-blocked", "test-provider/backup"],
      },
    },
  },
};

function operator() {
  return createTestOperatorAuthority({
    profileId: "image-reader",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg,
      policy: { sourceAgent: "main", allow: ["test-provider/allowed", "test-provider/backup"] },
      manifestPlugins: [],
    }),
  });
}

describe("operator model policy on image fallback", () => {
  it("rejects an explicit denied alias without trying a provider", async () => {
    const run = vi.fn();
    await expect(
      runWithImageModelFallback({
        cfg,
        manifestPlugins: [],
        operatorAuthority: operator(),
        modelOverride: "blocked-alias",
        run,
      }),
    ).rejects.toThrow("cannot use this model");
    expect(run).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps configured candidates in order (restricted: %s)",
    async (restricted) => {
      const run = vi.fn();
      if (restricted) {
        run.mockRejectedValueOnce(new Error("try the next candidate"));
      }
      run.mockResolvedValueOnce("answer");
      const authority = restricted
        ? operator()
        : createTestOperatorAuthority({
            profileId: "staff-reader",
            scopes: ["operator.write"],
          });
      await expect(
        runWithImageModelFallback({ cfg, manifestPlugins: [], operatorAuthority: authority, run }),
      ).resolves.toMatchObject({ result: "answer", model: restricted ? "backup" : "blocked" });
      expect(run.mock.calls).toEqual(
        restricted
          ? [
              ["test-provider", "allowed", true],
              ["test-provider", "backup", true],
            ]
          : [["test-provider", "blocked", true]],
      );
    },
  );

  it("follows the configured image chain under a policy without an allow list, minus deny", async () => {
    const authority = createTestOperatorAuthority({
      profileId: "image-reader",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg,
        policy: { sourceAgent: "main", deny: ["test-provider/blocked"] },
        manifestPlugins: [],
      }),
    });
    const run = vi.fn().mockRejectedValueOnce(new Error("try the next candidate"));
    run.mockResolvedValueOnce("answer");
    // also-blocked is a configured vision model outside the source agent's text models.
    await expect(
      runWithImageModelFallback({ cfg, manifestPlugins: [], operatorAuthority: authority, run }),
    ).resolves.toMatchObject({ result: "answer", model: "also-blocked" });
    expect(run.mock.calls).toEqual([
      ["test-provider", "allowed", true],
      ["test-provider", "also-blocked", true],
    ]);
    // A requested model still needs the policy's allowed set.
    for (const modelOverride of ["test-provider/also-blocked", "test-provider/blocked"]) {
      await expect(
        runWithImageModelFallback({
          cfg,
          manifestPlugins: [],
          operatorAuthority: authority,
          modelOverride,
          run,
        }),
      ).rejects.toThrow("cannot use this model");
    }
    expect(run).toHaveBeenCalledTimes(2);
  });
});
