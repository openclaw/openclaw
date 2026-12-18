import { booleanFlag, parseFlagArgs, stringFlag } from "./arg-utils.mts";

export type SqliteBenchmarkProfileId = "smoke" | "default" | "large";

export class CliUsageError extends Error {
  override name = "CliUsageError";
}

function parseProfile(raw: string | undefined): SqliteBenchmarkProfileId {
  if (!raw) {
    return "default";
  }
  if (raw === "smoke" || raw === "default" || raw === "large") {
    return raw;
  }
  throw new CliUsageError(
    `--profile must be one of smoke, default, large; got ${JSON.stringify(raw)}`,
  );
}

export function parseSqliteBenchmarkCli(
  argv: string[],
  valueFlags: ReadonlySet<string>,
):
  | { help: true }
  | { help: false; profile: SqliteBenchmarkProfileId; values: ReadonlyMap<string, string> } {
  const raw: Record<string, string> = {};
  const specs = [
    booleanFlag("--help", "--help", "1", { repeatable: true }),
    ...[...valueFlags].map((f) =>
      stringFlag(f, f, { allowInline: false, rejectShortOptions: true }),
    ),
  ];
  try {
    parseFlagArgs(argv, raw, specs, {
      ignoreDoubleDash: false,
      onUnhandledArg: (arg) => {
        throw new CliUsageError(`Unknown argument: ${arg}`);
      },
    });
  } catch (error) {
    throw error instanceof CliUsageError
      ? error
      : new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  if ("--help" in raw) {
    return { help: true };
  }
  const values = new Map(Object.entries(raw));
  return { help: false, profile: parseProfile(values.get("--profile")), values };
}
