import type { OpenClawIdAuthority } from "./authority.js";
import type { GatewayKeyRefusedError } from "./gateway-key.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";

type GatewayKey = Awaited<ReturnType<typeof import("./gateway-key.js").loadGatewaySigner>>;

export function createServiceGatewayKey(params: {
  getStateDir: () => string;
  getAuthority: () => Promise<OpenClawIdAuthority>;
}) {
  const load = async (): Promise<GatewayKey> => {
    const [{ loadGatewaySigner }, owner] = await Promise.all([
      import("./gateway-key.js"),
      params.getAuthority(),
    ]);
    return await loadGatewaySigner(params.getStateDir(), owner.current()?.binding?.body.k_gw);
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
    load,
    tryLoad,
    async refusal(): Promise<BoundKeyRefusal | undefined> {
      if (!(await params.getAuthority()).current()?.binding) {
        return undefined;
      }
      const loaded = await tryLoad();
      return loaded.ok ? undefined : loaded.refused.reason;
    },
  };
}
