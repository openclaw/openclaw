import { sha256 } from "@noble/hashes/sha2.js";
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { operatorScopeSatisfied } from "../../../src/shared/operator-scope-compat.js";
import { readBootRecord } from "../app/boot-record.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type {
  ConnectPlan,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import { eligibleHelloTarget, encodeHelloDigest, helloStorageKey } from "./gateway-hello-cache.ts";

function digest(fields: unknown[]) {
  return sha256(new TextEncoder().encode(JSON.stringify(fields)));
}
function helloDigest(fields: unknown[]) {
  return encodeHelloDigest(digest(fields));
}

type Features = NonNullable<GatewayHelloOk["features"]>;

const MAX_SIZE = 64 * 1024;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const revisionPattern = /^[A-Za-z0-9_-]{43}$/;

function identifiers(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(item),
    )
  );
}

function project(value: unknown): Features | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { methods, events, capabilities, catalogRevision } = value;
  if (
    !identifiers(methods) ||
    !identifiers(events) ||
    (capabilities !== undefined && !identifiers(capabilities)) ||
    typeof catalogRevision !== "string" ||
    !revisionPattern.test(catalogRevision)
  ) {
    return undefined;
  }
  return { methods, events, ...(capabilities ? { capabilities } : {}), catalogRevision };
}

function authenticatedOwner(auth?: GatewayHelloOk["auth"]): string | undefined {
  return auth?.role === "operator" &&
    Array.isArray(auth.scopes) &&
    operatorScopeSatisfied("operator.read", auth.scopes) &&
    auth.sessionCap !== "view" &&
    auth.sessionCap !== "none" &&
    auth.method &&
    ["token", "device-token", "trusted-proxy", "tailscale"].includes(auth.method) &&
    typeof auth.recoveryScope === "string" &&
    revisionPattern.test(auth.recoveryScope)
    ? auth.recoveryScope
    : undefined;
}

export class GatewayHelloStorage {
  cached?: Features;
  private key?: string;
  private binding?: string;
  private coldOwner?: string;
  matches(auth: GatewayHelloOk["auth"]) {
    return !this.coldOwner || this.coldOwner === authenticatedOwner(auth);
  }

  static open(options: GatewayBrowserClientOptions, params: ConnectPlan["params"], raw?: string) {
    const catalog = new GatewayHelloStorage();
    const { client, device, modelCatalog } = params;
    const storage = getSafeLocalStorage();
    if (
      !storage ||
      !eligibleHelloTarget(modelCatalog) ||
      !globalThis.location?.origin ||
      location.origin === "null" ||
      !operatorScopeSatisfied("operator.read", params.scopes ?? []) ||
      options.nativeConnectAuth ||
      options.bootstrapToken ||
      options.password ||
      client.id !== "openclaw-control-ui" ||
      client.mode !== "webchat"
    ) {
      return catalog;
    }
    try {
      const endpoint = new URL(options.url);
      if (
        endpoint.search ||
        endpoint.hash ||
        endpoint.username ||
        endpoint.password ||
        (endpoint.protocol !== "ws:" && endpoint.protocol !== "wss:")
      ) {
        return catalog;
      }
      catalog.key = helloStorageKey(digest([location.origin, endpoint.href]));
      const binding = helloDigest([
        location.origin,
        endpoint.href,
        client.id,
        client.mode,
        client.version,
        client.buildId,
        client.platform,
        device?.id,
      ]);
      catalog.binding = binding;
      const owner = options.offlineRecoveryScope;
      if (!owner || !revisionPattern.test(owner)) {
        return catalog;
      }
      if (!raw || raw.length > MAX_SIZE) {
        return catalog;
      }
      const boot = readBootRecord(gatewayCredentialScope(options.url), (method) =>
        method === "token"
          ? options.token
          : method === "device-token"
            ? params.auth?.deviceToken
            : options.token
              ? null
              : "",
      );
      if (
        boot?.recoveryScope !== owner ||
        boot.sessionCap === "view" ||
        boot.sessionCap === "none" ||
        boot.savedAt > Date.now()
      ) {
        return catalog;
      }
      const record: unknown = JSON.parse(raw);
      if (
        !isRecord(record) ||
        record.owner !== owner ||
        record.binding !== binding ||
        typeof record.savedAt !== "number" ||
        !Number.isSafeInteger(record.savedAt) ||
        record.savedAt > Date.now() ||
        Date.now() - record.savedAt > MAX_AGE
      ) {
        return catalog;
      }
      if (
        Object.keys(record).length !== 4 ||
        !isRecord(record.features) ||
        Object.keys(record.features).some(
          (field) => !["methods", "events", "capabilities", "catalogRevision"].includes(field),
        )
      ) {
        return catalog;
      }
      const features = project(record.features);
      if (
        features &&
        features.catalogRevision ===
          helloDigest([features.methods, features.events, features.capabilities])
      ) {
        catalog.cached = features;
        catalog.coldOwner = owner;
      }
    } catch {}
    return catalog;
  }

  persist(auth?: GatewayHelloOk["auth"], value?: Features) {
    this.coldOwner = undefined;
    const owner = authenticatedOwner(auth);
    if (!this.key) {
      return;
    }
    try {
      const features = owner && project(value);
      const raw =
        features && JSON.stringify({ owner, binding: this.binding, savedAt: Date.now(), features });
      const storage = getSafeLocalStorage();
      if (raw && raw.length <= MAX_SIZE) {
        storage?.setItem(this.key, raw);
      } else {
        storage?.removeItem(this.key);
      }
    } catch {}
  }
}
