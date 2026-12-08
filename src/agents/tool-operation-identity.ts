import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const operationSet = Symbol.for("openclaw.toolPolicyOperations");
type Named = { name: string; [operationSet]?: symbol };
// The marker survives spreads and plugin views; adapters never supply policy callbacks.
const sets = resolveGlobalSingleton(
  Symbol.for("openclaw.toolPolicyOperationSets"),
  () => new WeakMap<symbol, readonly string[]>(),
);
export function boundToolOperations(tool: Named): readonly string[] | undefined {
  const marker = tool[operationSet];
  return marker && sets.get(marker);
}
/** Return policy identities when capturing or expanding a grant, never a presentation alias. */
export function toolPolicyNames(tool: Named): readonly string[] {
  return boundToolOperations(tool) ?? [tool.name];
}
export function bindToolPolicyNames<T extends object>(tool: T, names: readonly string[]): T {
  const marker = Symbol("operation cap");
  sets.set(marker, Object.freeze([...names]));
  Object.defineProperty(tool, operationSet, {
    value: marker,
    enumerable: true,
    configurable: true,
  });
  return tool;
}
export function copyToolPolicyNames(source: Named, target: object): void {
  const marker = source[operationSet];
  if (marker) {
    Object.defineProperty(target, operationSet, {
      value: marker,
      enumerable: true,
      configurable: true,
    });
  }
}

/** Action-dispatched tools use Gateway action policy rather than whole-operation grants. */
export function hasToolActionSelector(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  return (
    Boolean(isRecord(schema.properties) && schema.properties.action) ||
    [schema.anyOf, schema.oneOf, schema.allOf].some(
      (variants) =>
        Array.isArray(variants) &&
        variants.some((variant) => isRecord(variant) && hasToolActionSelector(variant)),
    )
  );
}
