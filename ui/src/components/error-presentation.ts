const ERROR_ICON_PREFIX_TOKEN_RE = /(?:⚠️?|⛔|❌|🛠️?|✉️?)/gu;
const ERROR_ICON_PREFIX_RE = /^[ \t]*(?:⚠️?|⛔|❌|🛠️?|✉️?)(?:[ \t]*(?:⚠️?|⛔|❌|🛠️?|✉️?))*/u;

export function formatWebUiIconErrorText(error: string): string {
  return error.replace(ERROR_ICON_PREFIX_RE, (prefix) =>
    prefix.replace(ERROR_ICON_PREFIX_TOKEN_RE, ""),
  );
}
