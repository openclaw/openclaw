import type { OpenClawIdAuthority } from "./authority.js";
import type { GatewayKeyRefusedError } from "./gateway-key.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";

type GatewayKey = Awaited<ReturnType<typeof import("./gateway-key.js").loadGatewaySigner>>;

export function createServiceGatewayKey(params: {
  getStateDir: () => string;
  getAuthority: () => Promise<OpenClawIdAuthority>;
}) {
  type PublicKey = GatewayKey["pub"];
  let active: { stateDir: string; pub: PublicKey; key: Promise<GatewayKey> } | undefined;

  const read = (stateDir: string, pub?: PublicKey) => {
    const key = import("./gateway-key.js").then(({ loadGatewaySigner }) =>
      loadGatewaySigner(stateDir, pub),
    );
    active = pub ? { stateDir, pub, key } : undefined;
    void key.catch(() => {
      if (active?.key === key) {
        active = undefined;
      }
    });
    return key;
  };

  const load = async () => {
    const owner = await params.getAuthority();
    return read(params.getStateDir(), owner.current()?.binding?.body.k_gw);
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
    forBinding(this: void, pub: PublicKey) {
      const stateDir = params.getStateDir();
      return active?.pub === pub && active.stateDir === stateDir ? active.key : read(stateDir, pub);
    },
    clear() {
      active = undefined;
    },
    async refusal(): Promise<BoundKeyRefusal | undefined> {
      if (!(await params.getAuthority()).current()?.binding) {
        return undefined;
      }
      const loaded = await tryLoad();
      return loaded.ok ? undefined : loaded.refused.reason;
    },
  };
}
