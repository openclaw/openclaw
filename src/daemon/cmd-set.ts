type CmdSetAssignment = { key: string; value: string };

export function assertNoCmdLineBreak(value: string, field: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${field} cannot contain CR or LF in Windows task scripts.`);
  }
}

function escapeCmdSetAssignmentComponent(value: string, delayedExpansion: boolean): string {
  const escaped = delayedExpansion ? value.replace(/\^/g, "^^").replace(/!/g, "^!") : value;
  return escaped.replace(/%/g, "%%").replace(/"/g, '^"');
}

function unescapeCmdSetAssignmentComponent(value: string): string {
  return value.replace(/\^([\^"!])|%%/g, (_match, escaped: string | undefined) => escaped ?? "%");
}

export function parseCmdSetAssignment(
  line: string,
  requireLiteral = false,
): CmdSetAssignment | null {
  const raw = requireLiteral ? line.trimStart() : line.trim();
  if (!raw) {
    return null;
  }
  const quoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2;
  const assignment = quoted ? raw.slice(1, -1) : raw;
  const index = assignment.indexOf("=");
  if (index <= 0) {
    return null;
  }
  const key = assignment.slice(0, index).trim();
  const value = requireLiteral ? assignment.slice(index + 1) : assignment.slice(index + 1).trim();
  if (!key) {
    return null;
  }
  if (
    requireLiteral &&
    (key !== assignment.slice(0, index) ||
      /[%!^"]/.test(assignment.replace(/%%/g, "")) ||
      (!quoted && (assignment.startsWith("/") || /[&|<>()]/.test(assignment))))
  ) {
    return null;
  }
  if (!quoted && !requireLiteral) {
    return { key, value };
  }
  return {
    key: unescapeCmdSetAssignmentComponent(requireLiteral ? key.toUpperCase() : key),
    value: unescapeCmdSetAssignmentComponent(value),
  };
}

export function renderCmdSetAssignment(
  key: string,
  value: string,
  options: { delayedExpansion?: boolean } = {},
): string {
  assertNoCmdLineBreak(key, "Environment variable name");
  assertNoCmdLineBreak(value, "Environment variable value");
  const escapedKey = escapeCmdSetAssignmentComponent(key, options.delayedExpansion !== false);
  const escapedValue = escapeCmdSetAssignmentComponent(value, options.delayedExpansion !== false);
  return `set "${escapedKey}=${escapedValue}"`;
}
