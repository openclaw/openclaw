import type { ConfigUiHint } from "../shared/config-ui-hints-types.js";
import type { ConfigJsonSchemaObject } from "./schema.shared.js";

type ConfigValueUnit = NonNullable<ConfigUiHint["unit"]>;

// Config keys name their unit in the suffix (timeoutMs, idleMinutes, maxBytes).
const UNIT_SUFFIXES: ReadonlyArray<readonly [RegExp, ConfigValueUnit]> = [
  [/[a-z]Ms$/, "ms"],
  [/(^s|[a-z]S)econds$/, "seconds"],
  [/(^m|[a-z]M)inutes$/, "minutes"],
  [/(^h|[a-z]H)ours$/, "hours"],
  [/(^d|[a-z]D)ays$/, "days"],
  [/(^b|[a-z]B)ytes$/, "bytes"],
];

function isNumericSchema(schema: ConfigJsonSchemaObject): boolean {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.includes("number") || types.includes("integer");
}

/** Unit for a numeric config field whose key names it, such as `timeoutMs`. */
export function resolveConfigValueUnit(
  node: ConfigJsonSchemaObject,
  path: string,
): ConfigValueUnit | undefined {
  if (!isNumericSchema(node)) {
    return undefined;
  }
  const key = path.split(".").at(-1) ?? "";
  return UNIT_SUFFIXES.find(([pattern]) => pattern.test(key))?.[1];
}
