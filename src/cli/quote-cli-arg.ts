export function quotePowerShellArg(value: string): string {
  return `'${value.replace(/['‘-‛]/gu, "$&$&")}'`;
}

export function quoteCliArg(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatServiceCommand(argv: readonly string[]): string {
  if (process.platform !== "win32") {
    return argv.map(quoteCliArg).join(" ");
  }
  return argv.every((arg) => /^[A-Za-z0-9_/:=.\\+-]+$/.test(arg))
    ? argv.join(" ")
    : JSON.stringify(argv);
}
