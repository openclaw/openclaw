export function quotePowerShellArg(value: string): string {
  return `'${value.replace(/['‘-‛]/gu, "$&$&")}'`;
}

export function quoteCliArg(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
