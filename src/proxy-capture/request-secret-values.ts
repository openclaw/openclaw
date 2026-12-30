const CAPTURE_REQUEST_SECRET_VALUES = Symbol.for("openclaw.captureRequestSecretValues");

export function attachCaptureRequestSecretValues<T extends object>(
  target: T,
  values: readonly string[] | undefined,
): T {
  if (values?.length) {
    Object.defineProperty(target, CAPTURE_REQUEST_SECRET_VALUES, {
      value: values,
      enumerable: true,
    });
  }
  return target;
}

export function getCaptureRequestSecretValues(
  target: object | null | undefined,
): readonly string[] | undefined {
  if (!target || !(CAPTURE_REQUEST_SECRET_VALUES in target)) {
    return undefined;
  }
  const values = target[CAPTURE_REQUEST_SECRET_VALUES];
  return Array.isArray(values) &&
    values.every((value: unknown): value is string => typeof value === "string")
    ? values
    : undefined;
}
