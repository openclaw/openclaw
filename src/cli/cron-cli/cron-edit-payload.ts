export const assignIf = (
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  shouldAssign = value !== undefined,
) => {
  if (shouldAssign) {
    target[key] = value;
  }
};
