import { VITEST_SUBCOMMANDS } from "./vitest-cli-mode.mts";

export function nativeHelpRequested(
  args: string[],
  parseCLI: typeof import("vitest/node").parseCLI,
) {
  const controls: string[] = [];
  for (const [index, original] of args.entries()) {
    if (original === "--") {
      break;
    }
    const arg = original.replace(/^---+/u, "-");
    const projected = arg.startsWith("--")
      ? arg.replace(
          /^--(no-)?(help|h)(?=[.=]|$)/u,
          (_, no: string | undefined, name: string) =>
            `--${no ?? ""}${name === "h" ? "w" : "watch"}`,
        )
      : arg.startsWith("-no-")
        ? arg.replace(/^-no-(help|h)$/u, (_, name: string) =>
            name === "h" ? "-no-w" : "-no-watch",
          )
        : arg.replace(
            /^-(?!-)([^=]+)/u,
            (_, flags: string) => `-${flags.replace(/[^h]/gu, "x").replaceAll("h", "w")}`,
          );
    if (projected === arg || !/watch|w/u.test(projected)) {
      continue;
    }
    controls.push(projected);
    const value = args[index + 1];
    if (value && !value.startsWith("-")) {
      controls.push(value);
    }
  }
  return Boolean(
    parseCLI(["vitest", "run", ...controls], { allowUnknownOptions: true }).options.watch,
  );
}

export function parseVitestExecutionArgs(
  args: string[],
  parseCLI: typeof import("vitest/node").parseCLI,
) {
  try {
    if (nativeHelpRequested(args, parseCLI)) {
      return null;
    }
    const probe = parseCLI(["vitest", "run", ...args], { allowUnknownOptions: true });
    const command = probe.filter[0];
    const namedCommand = command !== undefined && VITEST_SUBCOMMANDS.has(command);
    if (
      command === "list" ||
      command === "init" ||
      (!namedCommand && "version" in probe.options && probe.options.version)
    ) {
      return null;
    }
    const parsed = parseCLI(["vitest", ...(namedCommand ? [] : ["run"]), ...args]);
    const { options, filter } = parsed;
    if (
      options.listTags ||
      options.clearCache ||
      options.mergeReports ||
      (options.standalone && !filter.length)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
