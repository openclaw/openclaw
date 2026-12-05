import { createHmac, randomBytes } from "node:crypto";
import type { ConditionalGatewayResponse } from "../../../packages/gateway-protocol/src/schema/conditional-response.js";

const key = randomBytes(32);
// The config read owner already invalidates by replacing its immutable snapshot.
const configValidators = new WeakMap<object, { scope: string; validator: string }>();

/** Only call after normal read authorization and the final caller-specific projection. */
export function conditionalGatewayResponse<T extends object>(
  method: "config.get" | "plugins.list" | "tools.effective",
  ifResponse: string | undefined,
  value: T,
  requestScope: readonly unknown[] = [],
): T | ConditionalGatewayResponse<T> {
  if (ifResponse === undefined) {
    return value;
  }
  // Opaque, process-local receipt; method and request scope prevent cross-RPC or
  // cross-target comparisons. Hash the wire projection, never undisclosed data.
  const scope = JSON.stringify([method, requestScope]);
  const cached = method === "config.get" ? configValidators.get(value) : undefined;
  const validator =
    cached?.scope === scope
      ? cached.validator
      : createHmac("sha256", key).update(scope).update(JSON.stringify(value)).digest("base64url");
  if (method === "config.get" && cached?.scope !== scope) {
    configValidators.set(value, { scope, validator });
  }
  return ifResponse === validator ? { validator, unchanged: true } : { validator, value };
}
