import { Type, type TLiteral } from "typebox";
import { FAILOVER_REASONS } from "../failover-reasons.js";

type LiteralSchemas<Values extends readonly string[]> = {
  -readonly [Index in keyof Values]: Values[Index] extends string ? TLiteral<Values[Index]> : never;
};

const failoverReasonLiteralSchemas = FAILOVER_REASONS.map((reason) =>
  Type.Literal(reason),
) as LiteralSchemas<typeof FAILOVER_REASONS>;

export const FailoverReasonSchema = Type.Union(failoverReasonLiteralSchemas);
