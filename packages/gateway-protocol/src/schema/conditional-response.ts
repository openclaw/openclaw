import { Type } from "typebox";

/** Omitted for a bare legacy response; empty string requests the first validator. */
export const ResponseValidatorParam = Type.Optional(
  Type.String({ maxLength: 43, pattern: "^(?:[A-Za-z0-9_-]{43})?$" }),
);

export type ConditionalGatewayResponse<T> =
  | { validator: string; value: T }
  | { validator: string; unchanged: true };
