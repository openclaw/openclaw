const COMPILER_FLAGS = new Set([
  "--no-maglev",
  "--maglev",
  "--no-concurrent-sparkplug",
  "--concurrent-sparkplug",
]);

export function resolveForwardedNodeCompilerArgs(): string[] {
  return process.execArgv.filter((arg) => COMPILER_FLAGS.has(arg.replaceAll("_", "-")));
}
