const DOUBLE_QUOTE_ESCAPES = new Set(["\\", '"', "$", "`", "\n", "\r"]);

function isDoubleQuoteEscape(next: string | undefined): next is string {
  return Boolean(next && DOUBLE_QUOTE_ESCAPES.has(next));
}

export function hasTopLevelShellControlOperator(raw: string): boolean {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let wordStart = true;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (escaped) {
      escaped = false;
      wordStart = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === "\\" && isDoubleQuoteEscape(raw[i + 1])) {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      return /[\r\n]/u.test(raw.slice(i + 1));
    }
    if (ch === "&" && (raw[i - 1] === ">" || raw[i - 1] === "<")) {
      wordStart = false;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r") {
      return true;
    }
    wordStart = /\s/u.test(ch);
  }

  return false;
}

type ShellSyntaxOptions = {
  rejectShellSyntax?: boolean;
  allowLiteralTilde?: boolean;
  allowLiteralDollar?: boolean;
  onUnquotedGlob?: (argvIndex: number) => void;
  onUnquotedTilde?: (argvIndex: number) => void;
  onUnquotedZshExpansion?: (argvIndex: number, char: string, atWordStart: boolean) => void;
  onAssignment?: (argvIndex: number) => void;
};

export function splitShellArgs(raw: string, options?: ShellSyntaxOptions): string[] | null {
  return splitQuotedArgs(raw, "shell", false, options);
}

export function splitPromptArgs(raw: string): string[] {
  return splitQuotedArgs(raw, "prompt") ?? raw.split(/\s+/u);
}

export function splitCommandArgs(raw: string, options: { allowUnclosedQuotes: true }): string[];
export function splitCommandArgs(
  raw: string,
  options?: { allowUnclosedQuotes?: boolean },
): string[] | null;
export function splitCommandArgs(
  raw: string,
  options?: { allowUnclosedQuotes?: boolean },
): string[] | null {
  return splitQuotedArgs(raw, "command", options?.allowUnclosedQuotes);
}

function splitQuotedArgs(
  raw: string,
  syntax: "shell" | "command" | "prompt",
  allowUnclosedQuotes = false,
  options?: ShellSyntaxOptions,
): string[] | null {
  const rejectShellSyntax = options?.rejectShellSyntax;
  const backslashEscapes = syntax !== "command";
  const tokens: string[] = [];
  let buf = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let wordStarted = false;
  let wordStart = 0;

  const pushToken = () => {
    if (buf.length > 0 || ((rejectShellSyntax || syntax === "prompt") && wordStarted)) {
      tokens.push(buf);
      buf = "";
    }
    wordStarted = false;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (escaped) {
      if (ch !== "\n") {
        buf += ch;
      }
      escaped = false;
      continue;
    }
    if (rejectShellSyntax && quote !== "'" && ch === "\\" && /[\r\n]/u.test(raw[i + 1] ?? "")) {
      return null;
    }
    if (backslashEscapes && !quote && ch === "\\") {
      escaped = true;
      wordStarted = true;
      continue;
    }
    if (quote) {
      const next = raw[i + 1];
      if (quote === '"' && backslashEscapes && ch === "\\" && isDoubleQuoteEscape(next)) {
        if (next !== "\n") {
          buf += next;
        }
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      } else {
        if (rejectShellSyntax && quote === '"' && (ch === "$" || ch === "`")) {
          return null;
        }
        buf += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wordStarted = true;
      continue;
    }
    if (syntax === "shell" && ch === "#" && (rejectShellSyntax ? !wordStarted : buf.length === 0)) {
      if (rejectShellSyntax) {
        return null;
      }
      break;
    }
    if (rejectShellSyntax && /[*?[]/u.test(ch)) {
      if (!options?.onUnquotedGlob) {
        return null;
      }
      options.onUnquotedGlob(tokens.length);
    }
    if (
      rejectShellSyntax &&
      (ch === "#" ||
        ch === "^" ||
        (ch === "=" &&
          (!wordStarted || raw[i - 1] === "=" || (buf.endsWith(":") && buf.includes("=")))))
    ) {
      options?.onUnquotedZshExpansion?.(tokens.length, ch, !wordStarted);
    }
    if (
      ch === "=" &&
      options?.onAssignment &&
      i - wordStart === buf.length &&
      /^[A-Za-z_]\w*\+?$/u.test(buf)
    ) {
      options.onAssignment(tokens.length);
    }
    if (
      rejectShellSyntax &&
      ch === "~" &&
      (!options?.allowLiteralTilde || !wordStarted || /[=:]$/u.test(buf))
    ) {
      if (!options?.onUnquotedTilde) {
        return null;
      }
      options.onUnquotedTilde(tokens.length);
    } else if (
      rejectShellSyntax &&
      (/[;&|<>`\r\n(){}]/u.test(ch) ||
        (ch === "$" &&
          !(
            options?.allowLiteralDollar &&
            !wordStarted &&
            (!raw[i + 1] || /[ \t]/u.test(raw[i + 1]!))
          )))
    ) {
      return null;
    }
    if (/\s/.test(ch)) {
      if (rejectShellSyntax && ch !== " " && ch !== "\t") {
        return null;
      }
      pushToken();
      wordStart = i + 1;
      continue;
    }
    buf += ch;
    wordStarted = true;
  }

  if (escaped || (!allowUnclosedQuotes && quote)) {
    return null;
  }
  pushToken();
  return tokens;
}
