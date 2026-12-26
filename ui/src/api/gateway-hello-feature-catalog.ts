import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { RevisionClient } from "../app/gateway-model-revision.ts";
import type {
  ConnectPlan,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import type { GatewayHelloStorage } from "./gateway-hello-storage.ts";
const CAPABILITY =
  "hello-feature-catalog-v1" satisfies typeof GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
const PREFIX = `${CAPABILITY}:`;
type Features = NonNullable<GatewayHelloOk["features"]>;

type Target = ConnectPlan["params"]["modelCatalog"];

export function loadGatewayHelloStorage() {
  return import("./gateway-hello-storage.ts");
}

export class GatewayHelloFeatureCatalog {
  constructor(private cached?: Features) {}
  private storage?: GatewayHelloStorage;
  private setup?: () => Promise<GatewayHelloStorage | undefined>;
  private target?: Target;
  private cold = false;

  static async open(
    options: GatewayBrowserClientOptions,
    params: ConnectPlan["params"],
    connection: RevisionClient,
  ) {
    const catalog = new GatewayHelloFeatureCatalog();
    const setup = () =>
      loadGatewayHelloStorage()
        .then(({ GatewayHelloStorage }) => GatewayHelloStorage.open(options, params, connection))
        .catch(() => undefined);
    if (options.offlineRecoveryScope) {
      catalog.storage = await setup();
      catalog.cached = catalog.storage?.cached;
      catalog.cold = Boolean(catalog.cached);
    } else {
      catalog.setup = setup;
    }
    return catalog;
  }

  disabled = false;

  offer(caps: readonly string[] | undefined, target?: Target): string[] {
    this.target = target;
    if (this.cold && !this.storage?.eligible(target)) {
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

  accept(hello: GatewayHelloOk, offered: readonly string[] | undefined): void {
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
    const cached = this.cached;
    const target = this.target;
    const save = (storage: GatewayHelloStorage | undefined) => {
      if (storage?.eligible(target) && cached === this.cached) {
        storage.persist(hello.auth, cached);
      }
    };
    if (this.setup) {
      void this.setup().then((storage) => save((this.storage = storage)));
      this.setup = undefined;
    } else {
      save(this.storage);
    }
  }
}
