import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { describe, expect, it, vi } from "vitest";
import * as matrixTargets from "../../resolve-targets.js";
import type { CoreConfig } from "../../types.js";
import type { MatrixResolvedAllowlistEntry } from "./config.js";
import { createMatrixVerificationLiveAuthorizationResolver } from "./verification-live-authorization.js";

const runtime = { log: () => {}, error: () => {} } as unknown as RuntimeEnv;

function resolveWith(params: {
  cfg: CoreConfig;
  startupResolvedEntries?: MatrixResolvedAllowlistEntry[];
}) {
  return createMatrixVerificationLiveAuthorizationResolver({
    getConfig: () => params.cfg,
    accountId: "default",
    allowFromResolvedEntries: params.startupResolvedEntries ?? [],
    runtime,
  })();
}

describe("createMatrixVerificationLiveAuthorizationResolver", () => {
  it("skips unresolved names when the current account allows everyone", async () => {
    const search = vi.spyOn(matrixTargets, "resolveMatrixTargets").mockResolvedValue([]);
    try {
      const dm = { allowFrom: ["Old Display Name", "*"] };
      const matrix = { dangerouslyAllowNameMatching: true, dm };
      await expect(
        resolveWith({ cfg: { channels: { matrix } } as CoreConfig }),
      ).resolves.toMatchObject({ allowFrom: ["*"] });
      expect(search).not.toHaveBeenCalled();
    } finally {
      search.mockRestore();
    }
  });
  it("keeps an opted-in name entry resolved through its startup id", async () => {
    const cfg = {
      channels: {
        matrix: {
          dangerouslyAllowNameMatching: true,
          dm: { allowFrom: ["Bob"] },
        },
      },
    } as CoreConfig;

    await expect(
      resolveWith({
        cfg,
        startupResolvedEntries: [{ input: "Bob", id: "@bob:example.org" }],
      }),
    ).resolves.toMatchObject({ allowFrom: ["@bob:example.org"] });
  });

  it("keeps access-group references symbolic for the shared resolver", async () => {
    const cfg = {
      channels: {
        matrix: {
          dm: { allowFrom: ["accessGroup:admins"] },
        },
      },
    } as CoreConfig;

    await expect(resolveWith({ cfg })).resolves.toMatchObject({
      allowFrom: ["accessGroup:admins"],
    });
  });
});
