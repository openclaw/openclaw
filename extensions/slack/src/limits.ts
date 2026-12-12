import { normalizeAccountId, resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export const SLACK_TEXT_LIMIT = 8000;

// Slack recommends no more than 4,000 characters for chat.postMessage text.
// Longer fallback posts can be split while the API returns only one timestamp.
// https://api.slack.com/methods/chat.postMessage#truncating
export const SLACK_MESSAGE_TEXT_RECOMMENDED_LIMIT = 4_000;

// chat.update documents 4,000 characters but rejects text above 4,000 UTF-8 bytes in live use.
// https://docs.slack.dev/reference/methods/chat.update/#errors
export const SLACK_EDIT_TEXT_MAX_BYTES = 4_000;

// Slack truncates chat.postMessage text above 40,000 characters.
// https://api.slack.com/methods/chat.postMessage#truncating
export const SLACK_MESSAGE_TEXT_HARD_LIMIT = 40_000;

export class SlackFileDownloadCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackFileDownloadCapError";
  }
}

export function resolveSlackMediaMaxMbConfigKey(
  cfg: OpenClawConfig | undefined,
  accountId: string | undefined,
): string {
  const accounts = cfg?.channels?.slack?.accounts;
  if (accounts && accountId) {
    const matchedKey = resolveAccountKey(
      accounts,
      normalizeAccountId(accountId),
      normalizeAccountId,
    );
    if (matchedKey && accounts[matchedKey]?.mediaMaxMb) {
      return `channels.slack.accounts.${matchedKey}.mediaMaxMb`;
    }
  }
  return "channels.slack.mediaMaxMb";
}

export function assertSlackFileWithinDownloadCap(
  fileId: string,
  size: number | undefined,
  maxBytes: number,
  configKey = "channels.slack.mediaMaxMb",
): void {
  if (typeof size !== "number" || size <= maxBytes) {
    return;
  }
  const toMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  throw new SlackFileDownloadCapError(
    `Slack file ${fileId} is ${toMb(size)} MB, above the ${toMb(maxBytes)} MB download cap for this Slack account (raise ${configKey} to allow it).`,
  );
}
