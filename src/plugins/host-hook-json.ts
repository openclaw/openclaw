export type PluginJsonValue =
  | string
  | number
  | boolean
  | null
  | PluginJsonValue[]
  | { [key: string]: PluginJsonValue };

const PLUGIN_JSON_VALUE_LIMITS = {
  maxDepth: 32,
  maxNodes: 4096,
  maxObjectKeys: 512,
  maxStringLength: 64 * 1024,
  maxSerializedBytes: 256 * 1024,
};

const NOT_PLAIN_JSON = "has a value that is not plain JSON";
const STRING_TOO_LONG = `has a string or key longer than ${PLUGIN_JSON_VALUE_LIMITS.maxStringLength} UTF-16 code units`;

function findPluginJsonValueViolation(
  value: unknown,
  state: { depth: number; nodes: number },
): string | undefined {
  const limits = PLUGIN_JSON_VALUE_LIMITS;
  state.nodes += 1;
  if (state.nodes > limits.maxNodes) {
    return `has more than ${limits.maxNodes} nodes`;
  }
  if (state.depth > limits.maxDepth) {
    return `is nested more than ${limits.maxDepth} levels deep`;
  }
  if (value === null || typeof value === "boolean") {
    return undefined;
  }
  if (typeof value === "string") {
    return value.length <= limits.maxStringLength ? undefined : STRING_TOO_LONG;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? undefined : NOT_PLAIN_JSON;
  }
  let violation: string | undefined;
  if (Array.isArray(value)) {
    state.depth += 1;
    const ok = value.every((entry) => {
      violation = findPluginJsonValueViolation(entry, state);
      return violation === undefined;
    });
    state.depth -= 1;
    return ok ? undefined : (violation ?? NOT_PLAIN_JSON);
  }
  if (typeof value !== "object") {
    return NOT_PLAIN_JSON;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return NOT_PLAIN_JSON;
  }
  const keys = Object.keys(value);
  if (keys.length > limits.maxObjectKeys) {
    return `has an object with more than ${limits.maxObjectKeys} keys`;
  }
  state.depth += 1;
  keys.every((key) => {
    violation =
      key.length <= limits.maxStringLength
        ? findPluginJsonValueViolation(Reflect.get(value, key), state)
        : STRING_TOO_LONG;
    return violation === undefined;
  });
  state.depth -= 1;
  return violation;
}

/** Returns why a value is not bounded JSON, or undefined when it is. */
function describePluginJsonValueViolation(value: unknown): string | undefined {
  const violation = findPluginJsonValueViolation(value, { depth: 0, nodes: 0 });
  if (violation !== undefined) {
    return violation;
  }
  const { maxSerializedBytes } = PLUGIN_JSON_VALUE_LIMITS;
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxSerializedBytes
      ? undefined
      : `is larger than ${maxSerializedBytes} bytes of serialized UTF-8 JSON`;
  } catch {
    return NOT_PLAIN_JSON;
  }
}

/** Narrows a value or throws the error built from the violation this single pass found. */
export function assertPluginJsonValue(
  value: unknown,
  createError: (violation: string) => Error,
): asserts value is PluginJsonValue {
  const violation = describePluginJsonValueViolation(value);
  if (violation !== undefined) {
    throw createError(violation);
  }
}

export function isPluginJsonValue(value: unknown): value is PluginJsonValue {
  return describePluginJsonValueViolation(value) === undefined;
}
