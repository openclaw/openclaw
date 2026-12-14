export function findDockerArgsCall(calls: unknown[][], command: string): string[] | undefined {
  return calls.find((call) => Array.isArray(call[0]) && call[0][0] === command)?.[0] as
    | string[]
    | undefined;
}

export function collectDockerFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (const [i, arg] of args.entries()) {
    const value = args.at(i + 1);
    if (arg === flag && value !== undefined) {
      values.push(value);
    }
  }
  return values;
}
