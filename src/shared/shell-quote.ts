export function shellEscape(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function shellEscapeBackslash(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
