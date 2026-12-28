export const FLAG_TERMINATOR: "--";
export const ROOT_VALUE_FLAGS: ReadonlySet<string>;

export function isValueToken(arg: string | undefined): boolean;
export function consumeRootOptionToken(args: ReadonlyArray<string>, index: number): number;
export function consumeRootCommandOptionToken(args: readonly string[], index: number): number;
export function consumeKnownOptionToken(
  args: readonly string[],
  index: number,
  booleanFlags: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  mode?: "route" | "command-path",
): number;
export function getRootOptionAwareCommandPath(argv: readonly string[], depth: number): string[];
export function rewriteUpdateFlagArgv(argv: string[]): string[];
export function isUpdateCommandArgv(argv: string[]): boolean;
export function getAgentSubcommand(argv: readonly string[]): string | undefined;
export function getAgentExecOutputMode(argv: readonly string[]): "json" | "text" | undefined;
export function isLocalAgentExecCommandArgv(
  argv: readonly string[],
  env?: NodeJS.ProcessEnv,
): boolean;
export function parseCliContainerArgs(
  argv: readonly string[],
): { ok: true; container: string | null; argv: string[] } | { ok: false; error: string };
export function takeCliRootOptionValue(
  raw: string,
  next: string | undefined,
): { value: string | null; consumedNext: boolean };
export function scanCliRootOptions(
  argv: readonly string[],
  visit: (params: {
    arg: string;
    args: string[];
    index: number;
    out: string[];
  }) =>
    | { kind: "pass" }
    | { kind: "handled"; consumedNext?: boolean }
    | { kind: "error"; error: string },
): { ok: true; argv: string[] } | { ok: false; error: string };
export function isAgentExecCommandArgv(argv: readonly string[]): boolean;

type CommandPositionalsParseOptions = {
  commandPath: ReadonlyArray<string>;
  booleanFlags?: ReadonlyArray<string>;
  valueFlags?: ReadonlyArray<string>;
  maxPositionals?: number;
  mode?: "route" | "command-path";
};

export function getCommandPositionalsWithRootOptions(
  argv: readonly string[],
  options: CommandPositionalsParseOptions,
): string[] | null;
export function getCommandArgsWithRootOptions(
  argv: readonly string[],
  options: Omit<CommandPositionalsParseOptions, "maxPositionals">,
): string[] | null;
