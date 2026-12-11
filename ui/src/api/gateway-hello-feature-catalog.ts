import { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { GatewayHelloOk } from "./gateway-connect-plan.ts";

const CAPABILITY = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
type Features = NonNullable<GatewayHelloOk["features"]>;

export class GatewayHelloFeatureCatalog {
  // Only the same browser client may offer this revision. There is no persisted state.
  private cached: { revision: string; features: Features } | undefined;

  offer(caps: readonly string[] | undefined): string[] {
    return [
      ...(caps ?? []),
      CAPABILITY,
      ...(this.cached ? [`${CAPABILITY}:${this.cached.revision}`] : []),
    ];
  }

  accept(hello: GatewayHelloOk, offered: readonly string[] | undefined): void {
    const features = hello.features;
    const revision = features?.catalogRevision;
    if (features?.catalogUnchanged) {
      if (
        !this.cached ||
        this.cached.revision !== revision ||
        !offered?.includes(`${CAPABILITY}:${revision}`)
      ) {
        this.cached = undefined;
        throw new Error("Gateway returned an unknown hello feature catalog revision");
      }
      hello.features = structuredClone(this.cached.features);
      return;
    }
    this.cached =
      features && revision ? { revision, features: structuredClone(features) } : undefined;
  }
}
