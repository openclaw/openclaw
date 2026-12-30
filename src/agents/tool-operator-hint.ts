const TOOL_OPERATOR_HINT = Symbol.for("openclaw.toolOperatorHint");

export function withToolOperatorHint<E>(error: E, hint: string): E {
  if (!(error instanceof Error) || !Object.isExtensible(error) || readToolOperatorHint(error)) {
    return error;
  }
  Object.defineProperty(error, TOOL_OPERATOR_HINT, {
    configurable: true,
    enumerable: false,
    value: hint,
    writable: true,
  });
  return error;
}

export function readToolOperatorHint(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const hint: unknown = Object.getOwnPropertyDescriptor(error, TOOL_OPERATOR_HINT)?.value;
  return typeof hint === "string" && hint.trim() ? hint : undefined;
}
