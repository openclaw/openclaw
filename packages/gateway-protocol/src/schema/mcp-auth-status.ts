import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const McpAuthStatusParamsSchema = closedObject({});

export const McpAuthStatusResultSchema = closedObject({
  servers: Type.Array(
    closedObject({
      serverName: NonEmptyString,
      state: stringLiteralUnion([
        "authorized",
        "requires-authorization",
        "pending-authorization",
        "unauthenticated",
      ]),
      missingAllowedScopes: Type.Optional(Type.Boolean()),
    }),
  ),
  recheckAfterMs: Type.Optional(Type.Integer({ minimum: 1 })),
});

export type McpAuthStatusParams = Static<typeof McpAuthStatusParamsSchema>;
export type McpAuthStatusResult = Static<typeof McpAuthStatusResultSchema>;
