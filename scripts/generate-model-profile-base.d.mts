type ProfileSource = readonly [
  exportStem: string,
  source: string,
  manifestDefault?: { provider: string; model: string },
];

export function generateModelProfileModules(
  sources?: readonly ProfileSource[],
): Promise<Map<string, string>>;
