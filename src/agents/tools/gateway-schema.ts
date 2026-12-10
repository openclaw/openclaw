/**
 * Keeps the gateway timeout parameter aligned across tools that call Gateway methods.
 */
import { optionalPositiveIntegerSchema } from "../schema/typebox.js";

export function gatewayCallOptionSchemaProperties() {
  return {
    timeoutMs: optionalPositiveIntegerSchema(),
  };
}
