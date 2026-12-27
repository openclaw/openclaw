import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { GatewayHelloOk } from "./gateway-connect-plan.ts";

const CAPABILITY =
  "hello-feature-catalog-v1" satisfies typeof GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
const PREFIX = `${CAPABILITY}:`;
type Features = NonNullable<GatewayHelloOk["features"]>;

export class GatewayHelloFeatureCatalog {
  constructor(private cached?: Features) {}

  disabled = false;

  offer(caps: readonly string[] | undefined): string[] {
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
    const features = hello.features;
    const revision = features?.catalogRevision;
    if (features?.catalogUnchanged) {
      if (
        this.disabled ||
        !this.cached ||
        this.cached.catalogRevision !== revision ||
        !offered?.includes(`${CAPABILITY}:${revision}`)
      ) {
        this.cached = undefined;
        this.disabled = true;
        throw new Error("unknown hello feature catalog revision");
      }
      hello.features = structuredClone(this.cached);
      return;
    }
    this.cached = features && revision ? structuredClone(features) : undefined;
  }
}
