import path from "node:path";

type NativeTestRunnerOptions = {
  node?: readonly string[];
  bun?: readonly string[];
};

export function nativeTestRunnerArgs(
  files: readonly string[],
  options: NativeTestRunnerOptions = {},
): string[] {
  if (process.versions.bun) {
    return [
      "test",
      ...(options.bun ?? []),
      ...files.map((file) => (path.isAbsolute(file) ? file : `./${file}`)),
    ];
  }
  return [...(options.node ?? []), "--test", ...files];
}
