import { OpenClawIdStartError, UPGRADE_REQUIRES_GATEWAY_KEY } from "./authority-result.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { GatewayKeyRefusedError } from "./gateway-key.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";

type GatewayKey = Awaited<ReturnType<typeof import("./gateway-key.js").loadGatewaySigner>>;

export function createServiceGatewayKey(params: {
  getStateDir: () => string;
  getAuthority: () => Promise<OpenClawIdAuthority>;
}) {
  let failure: unknown;
  const load = async (promote = true): Promise<GatewayKey> => {
    const [{ GatewayKeyRefusedError, loadGatewaySigner }, owner] = await Promise.all([
      import("./gateway-key.js"),
      params.getAuthority(),
    ]);
    try {
      const key = await loadGatewaySigner(
        params.getStateDir(),
        owner.current()?.binding?.body.k_gw,
        promote,
      );
      failure = undefined;
      return key;
    } catch (error) {
      failure =
        error instanceof GatewayKeyRefusedError
          ? new OpenClawIdStartError(UPGRADE_REQUIRES_GATEWAY_KEY)
          : error;
      throw error;
    }
  };

  const tryLoad = async (): Promise<
    ({ ok: true } & GatewayKey) | { ok: false; refused: GatewayKeyRefusedError }
  > => {
    const { GatewayKeyRefusedError } = await import("./gateway-key.js");
    try {
      return { ok: true, ...(await load()) };
    } catch (error) {
      if (error instanceof GatewayKeyRefusedError) {
        return { ok: false, refused: error };
      }
      throw error;
    }
  };

  return {
    load: () => load(),
    tryLoad,
    /** Checks that a linked claw's bound key can be used, active or staged. Changes no files. */
    async verify(): Promise<void> {
      if ((await params.getAuthority()).current()?.binding) {
        await load(false);
      }
    },
    /** Why the last load or check failed, if it did. Reads no files. */
    failure: () => failure,
    async refusal(): Promise<BoundKeyRefusal | undefined> {
      if (!(await params.getAuthority()).current()?.binding) {
        return undefined;
      }
      const loaded = await tryLoad();
      return loaded.ok ? undefined : loaded.refused.reason;
    },
  };
}
