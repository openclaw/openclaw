import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { operatorScopeSatisfied } from "../../../src/shared/operator-scope-compat.js";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { readBootRecord } from "../app/boot-record.ts";
import { readModelRevision, type RevisionClient } from "../app/gateway-model-revision.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type {
  ConnectPlan,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "./gateway-connect-plan.ts";

export { saveModelRevision } from "../app/gateway-model-revision.ts";

type Features = NonNullable<GatewayHelloOk["features"]>;

const MAX_SIZE = 64 * 1024;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const revisionPattern = /^[A-Za-z0-9_-]{43}$/;
type Target = ConnectPlan["params"]["modelCatalog"];

function eligible(target: Target): boolean {
  if (target) {
    return !("shortId" in target) && !isIncognitoSessionKey(target.sessionKey);
  }
  const route = sessionRefFromPath(globalThis.location?.pathname ?? "");
  return (
    route?.kind === "main" ||
    (route?.kind === "literal" && !isIncognitoSessionKey(route.sessionKey))
  );
}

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

async function digest(fields: unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const result = await crypto.subtle.digest("SHA-256", bytes);
  let binary = "";
  for (const byte of new Uint8Array(result)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/[=]+$/u, "");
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
  eligible(target: Target) {
    return eligible(target);
  }

  static async open(
    options: GatewayBrowserClientOptions,
    params: ConnectPlan["params"],
    connection: RevisionClient,
  ) {
    const catalog = new GatewayHelloStorage();
    const { client, device, modelCatalog } = params;
    const storage = getSafeLocalStorage();
    if (
      !storage ||
      !eligible(modelCatalog) ||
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
      const [key, binding] = await Promise.all([
        digest([location.origin, endpoint.href]),
        digest([
          location.origin,
          endpoint.href,
          client.id,
          client.mode,
          client.version,
          client.buildId,
          client.platform,
          device?.id,
        ]),
      ]);
      catalog.key = "openclaw.control.helloFeatures.v1:" + key;
      catalog.binding = binding;
      const owner = options.offlineRecoveryScope;
      if (!owner || !revisionPattern.test(owner)) {
        return catalog;
      }
      const raw = storage.getItem(catalog.key);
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
          (await digest([features.methods, features.events, features.capabilities]))
      ) {
        catalog.cached = features;
        catalog.coldOwner = owner;
        if (
          connection.offlineRecoveryScope === owner &&
          modelCatalog &&
          "knownModelCatalogRevision" in params &&
          !params.knownModelCatalogRevision
        ) {
          const hint = readModelRevision(connection, modelCatalog);
          if (hint) {
            params.knownModelCatalogRevision = hint;
          }
        }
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
