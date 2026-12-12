import type { BufferedCommandResult } from "../process/exec.js";

export function pkgQueryResult(
  stdout = "",
  overrides: Partial<BufferedCommandResult> = {},
): BufferedCommandResult {
  return {
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
    ...overrides,
  };
}

/** Answers `pkg which -q` or `pacman -Qqo` like a database that registers `owned`. */
export function pkgOwnerQuery(owned: readonly string[] = []) {
  return async (argv: string[]): Promise<BufferedCommandResult> => {
    const paths = argv.filter((arg) => arg.startsWith("/") && arg !== "/usr/sbin/pkg");
    if (paths.some((file) => owned.includes(file))) {
      return pkgQueryResult("openclaw\n");
    }
    return argv[0] === "pacman"
      ? pkgQueryResult("", {
          code: paths.length,
          stderr: Buffer.from(paths.map((file) => `error: No package owns ${file}\n`).join("")),
        })
      : pkgQueryResult("", { code: 1 });
  };
}
