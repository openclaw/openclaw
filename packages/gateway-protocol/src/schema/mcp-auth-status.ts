import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const McpAuthStatusParamsSchema = closedObject({});

/** Saved shared sign-ins, not service health. The Gateway clock owns grant expiry. */
export const McpAuthStatusResultSchema = closedObject({
  /** The callback this Gateway uses for shared sign-in links, even before a server is added. */
  linkRedirectUrl: Type.Optional(NonEmptyString),
  servers: Type.Array(
    closedObject({
      serverName: NonEmptyString,
      state: stringLiteralUnion([
        "authorized",
        "requires-authorization",
        "pending-authorization",
        "unauthenticated",
      ]),
    }),
  ),
  recheckAfterMs: Type.Optional(Type.Integer({ minimum: 1 })),
});

export type McpAuthStatusParams = Static<typeof McpAuthStatusParamsSchema>;
export type McpAuthStatusResult = Static<typeof McpAuthStatusResultSchema>;
