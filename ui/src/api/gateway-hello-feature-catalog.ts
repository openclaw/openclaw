import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type {
  ConnectPlan,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import { eligibleHelloTarget } from "./gateway-hello-cache.ts";
import { GatewayHelloStorage } from "./gateway-hello-storage.ts";
const CAPABILITY =
  "hello-feature-catalog-v1" satisfies typeof GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
const PREFIX = `${CAPABILITY}:`;
type Features = NonNullable<GatewayHelloOk["features"]>;

type Target = ConnectPlan["params"]["modelCatalog"];

export class GatewayHelloFeatureCatalog {
  private cold = false;
  constructor(
    private cached?: Features,
    private storage?: GatewayHelloStorage,
  ) {
    this.cold = Boolean(storage?.cached);
  }

  static open(options: GatewayBrowserClientOptions, params: ConnectPlan["params"], raw: string) {
    const storage = GatewayHelloStorage.open(options, params, raw);
    return new GatewayHelloFeatureCatalog(storage.cached, storage);
  }

  disabled = false;

  offer(caps: readonly string[] | undefined, target?: Target): string[] {
    if (this.cold && !eligibleHelloTarget(target)) {
      this.cold = false;
      this.cached = undefined;
    }
    const result = (caps ?? []).filter((cap) => cap !== CAPABILITY && !cap.startsWith(PREFIX));
    if (!this.disabled) {
      result.push(CAPABILITY);
      if (this.cached) {
        result.push(`${PREFIX}${this.cached.catalogRevision}`);
      }
    }
    return result;
  }

  accept(
    hello: GatewayHelloOk,
    params: ConnectPlan["params"],
    options?: GatewayBrowserClientOptions,
  ): void {
    const offered = params.caps;
    const cold = this.cold;
    this.cold = false;
    const features = hello.features;
    const revision = features?.catalogRevision;
    if (features?.catalogUnchanged) {
      if (
        this.disabled ||
        (cold &&
          (!this.storage?.matches(hello.auth) ||
            typeof features.catalogUnchanged !== "boolean" ||
            !Array.isArray(features.methods) ||
            features.methods.length !== 0 ||
            !Array.isArray(features.events) ||
            features.events.length !== 0 ||
            features.capabilities !== undefined)) ||
        !this.cached ||
        this.cached.catalogRevision !== revision ||
        !offered?.includes(`${CAPABILITY}:${revision}`)
      ) {
        this.cached = undefined;
        this.disabled = true;
        this.storage?.persist(undefined);
        throw new Error("unknown hello feature catalog revision");
      }
      hello.features = structuredClone(this.cached);
      return;
    }
    this.cached = features && revision ? structuredClone(features) : undefined;
    if (options && (params.modelCatalog || options.offlineRecoveryScope)) {
      GatewayHelloStorage.open(options, params).persist(hello.auth, this.cached);
    }
  }
}
