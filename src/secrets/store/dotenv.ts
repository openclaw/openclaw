const DOTENV_ASSIGNMENT_RE =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gmu;

export function parseSecretStoreDotEnvText(raw: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const normalized = raw.replace(/\r\n?/gu, "\n");
  DOTENV_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOTENV_ASSIGNMENT_RE.exec(normalized)) !== null) {
    const key = match[1];
    if (!key) {
      continue;
    }
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/gmu, "$2");
    if (quote === '"') {
      value = value.replace(/\\n/gu, "\n").replace(/\\r/gu, "\r");
    }
    entries[key] = value;
  }
  return entries;
}
