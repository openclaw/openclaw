import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const operationSet = Symbol.for("openclaw.toolPolicyOperations");
const operationResolver = Symbol.for("openclaw.toolPolicyOperationResolver");
const turnOnly = Symbol.for("openclaw.toolPolicyTurnOnly");
type ToolOperationResolver = (input: unknown) => string | undefined;
type Named = {
  name: string;
  [operationSet]?: symbol;
  [operationResolver]?: ToolOperationResolver;
  [turnOnly]?: true;
};
const sets = resolveGlobalSingleton(
  Symbol.for("openclaw.toolPolicyOperationSets"),
  () => new WeakMap<symbol, readonly string[]>(),
);
export function boundToolOperations(tool: Named): readonly string[] | undefined {
  const marker = tool[operationSet];
  return marker && sets.get(marker);
}
export function toolPolicyNames(tool: Named): readonly string[] {
  return boundToolOperations(tool) ?? [tool.name];
}
export function bindTurnOnlyToolAuthority(tool: Named): void {
  Object.defineProperty(tool, turnOnly, { value: true, enumerable: true, configurable: true });
}
export function hasTurnOnlyToolAuthority(tool: Named): boolean {
  return tool[turnOnly] === true;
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
  for (const key of [operationSet, operationResolver, turnOnly] as const) {
    const value = source[key];
    if (value) {
      Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
    }
  }
}
export function bindToolOperationResolver<T extends object>(
  tool: T,
  resolve: ToolOperationResolver,
): T {
  Object.defineProperty(tool, operationResolver, {
    value: resolve,
    enumerable: true,
    configurable: true,
  });
  return tool;
}
export function clearToolOperationResolver(tool: object): void {
  Reflect.deleteProperty(tool, operationResolver);
}
export function readToolOperationResolver(tool: Named): ToolOperationResolver | undefined {
  return tool[operationResolver];
}

export function hasToolActionSelector(
  schema: unknown,
  options?: { requiredInBranch: boolean },
): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  return (
    (isRecord(schema.properties) &&
      Boolean(schema.properties.action) &&
      (!options?.requiredInBranch ||
        (Array.isArray(schema.required) && schema.required.includes("action")))) ||
    [schema.anyOf, schema.oneOf, schema.allOf].some(
      (variants) =>
        Array.isArray(variants) &&
        variants.some((variant) => hasToolActionSelector(variant, options)),
    )
  );
}
