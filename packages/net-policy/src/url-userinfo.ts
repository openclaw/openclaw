export function stripUrlUserInfo(value: string): string {
  const parsed = URL.parse(value);
  if (!parsed || (!parsed.username && !parsed.password)) {
    return value;
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}
