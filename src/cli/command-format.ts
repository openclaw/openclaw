import { isValidProfileName, normalizeProfileName } from "./profile-name.js";

const CLI_PREFIX_RE = /^(?:(?:pnpm|npm|bunx|npx)\s+)?openclaw(?=\s|$)/;
const CONTAINER_FLAG_RE = /(?:^|\s)--container(?:\s|=|$)/;
const PROFILE_FLAG_RE = /(?:^|\s)--profile(?:\s|=|$)/;
const DEV_FLAG_RE = /(?:^|\s)--dev(?:\s|$)/;
const UPDATE_RE = /^(?:\s+--(?:dev|no-color|(?:profile|log-level)[=\s]+\S+))*\s+update(?:\s|$)/;
const CONTAINER_HINT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export function formatCliCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return formatCommand(command, env, normalizeProfileName(env.OPENCLAW_PROFILE));
}

export function formatRecoveryCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const profile = env.OPENCLAW_PROFILE?.trim();
  const selected = profile && isValidProfileName(profile) ? profile : null;
  return formatCommand(command, env, selected);
}

export function formatDoctorRecoveryCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inheritedDev = env.OPENCLAW_PROFILE?.trim() === "dev" && !env.OPENCLAW_GATEWAY_PORT?.trim();
  if (!inheritedDev) {
    return formatRecoveryCommand(command, env);
  }
  const targeted = formatCommand(command, env, null);
  return targeted === command
    ? `${command} (only in a shell with OPENCLAW_PROFILE=dev and OPENCLAW_GATEWAY_PORT unset)`
    : targeted;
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
