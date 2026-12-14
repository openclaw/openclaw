import { optionalPositiveIntegerSchema } from "../schema/typebox.js";

export function gatewayCallOptionSchemaProperties() {
  return {
    timeoutMs: optionalPositiveIntegerSchema(),
  };
}
