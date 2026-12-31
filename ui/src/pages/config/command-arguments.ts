export function commandArguments(value: unknown) {
  const args: readonly unknown[] = Array.isArray(value) ? value : [];
  const readOnly = args.some((arg) => typeof arg === "string" && /[\r\n]/.test(arg));
  const text = readOnly ? args.map((arg) => JSON.stringify(arg)).join("\n") : args.join("\n");
  return { args, readOnly, text };
}
