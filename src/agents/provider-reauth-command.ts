import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { formatCliCommand } from "../cli/command-format.js";

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildProviderReauthCommand(
  provider: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const trimmed = provider.trim();
  if (!trimmed || containsAsciiControlCharacter(trimmed)) {
    return undefined;
  }
  return formatCliCommand(
    `openclaw models auth login --provider ${quotePosixShellArg(trimmed)} --force`,
    env,
  );
}
