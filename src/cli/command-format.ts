import { isValidProfileName, normalizeProfileName } from "./profile-name.js";

const CLI_PREFIX_RE = /^(?:(?:pnpm|npm|bunx|npx)\s+)?openclaw(?=\s|$)/;
const CONTAINER_FLAG_RE = /(?:^|\s)--container(?:\s|=|$)/;
const PROFILE_FLAG_RE = /(?:^|\s)--profile(?:\s|=|$)/;
const DEV_FLAG_RE = /(?:^|\s)--dev(?:\s|$)/;
const UPDATE_RE = /^(?:\s+--(?:dev|no-color|(?:profile|log-level)[=\s]+\S+))*\s+update(?:\s|$)/;
const CONTAINER_HINT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const EMBEDDED_CLI_COMMAND_RE = /openclaw(?=\s|$)/g;

export function formatCliCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return formatCommand(command, env, normalizeProfileName(env.OPENCLAW_PROFILE));
}

function resolveRecoveryProfile(env: Record<string, string | undefined>): string | null {
  const profile = env.OPENCLAW_PROFILE?.trim();
  return profile && isValidProfileName(profile) ? profile : null;
}

export function formatRecoveryCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return formatCommand(command, env, resolveRecoveryProfile(env));
}

export function formatRecoveryHint(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const profile = resolveRecoveryProfile(env);
  const output: string[] = [];
  let cursor = 0;
  const matches = [...text.matchAll(EMBEDDED_CLI_COMMAND_RE)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const offset = match.index ?? 0;
    if (offset < cursor) {
      continue;
    }
    const previous = offset === 0 ? "" : text[offset - 1];
    if (previous && /[A-Za-z0-9_./@-]/u.test(previous)) {
      continue;
    }
    let end = matches[index + 1]?.index ?? text.length;
    for (const delimiter of ["`", "\n"]) {
      const delimiterIndex = text.indexOf(delimiter, offset + match[0].length);
      if (delimiterIndex !== -1 && delimiterIndex < end) {
        end = delimiterIndex;
      }
    }
    const sentenceEnd = /[.!?](?=\s)/u.exec(text.slice(offset + match[0].length, end));
    if (sentenceEnd) {
      end = offset + match[0].length + sentenceEnd.index;
    }
    const command = text.slice(offset, end);
    output.push(text.slice(cursor, offset), formatCommand(command, env, profile));
    cursor = end;
  }
  output.push(text.slice(cursor));
  return output.join("");
}

export function formatNonDevRecoveryCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const profile = env.OPENCLAW_PROFILE?.trim();
  return !profile || profile === "dev" ? command : formatRecoveryCommand(command, env);
}

function formatCommand(
  command: string,
  env: Record<string, string | undefined>,
  profile: string | null,
): string {
  const rawContainer = env.OPENCLAW_CONTAINER_HINT?.trim();
  const container = rawContainer && CONTAINER_HINT_RE.test(rawContainer) ? rawContainer : undefined;
  if (!container && !profile) {
    return command;
  }
  if (!CLI_PREFIX_RE.test(command)) {
    return command;
  }
  let addition: string | undefined;
  if (
    container &&
    !CONTAINER_FLAG_RE.test(command) &&
    !UPDATE_RE.test(command.replace(CLI_PREFIX_RE, ""))
  ) {
    addition = `--container ${container}`;
  }
  if (!container && profile && !PROFILE_FLAG_RE.test(command) && !DEV_FLAG_RE.test(command)) {
    addition = `--profile ${profile}`;
  }
  return addition ? command.replace(CLI_PREFIX_RE, (match) => `${match} ${addition}`) : command;
}
