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
  fileRedirects?: { zsh: boolean; onRedirect: () => void };
  allowLiteralTilde?: boolean;
  onUnquotedGlob?: (argvIndex: number) => void;
  onUnquotedTilde?: (argvIndex: number, prefix: string) => void;
  onUnquotedZshExpansion?: (argvIndex: number) => void;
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
  const redirects = rejectShellSyntax && options?.fileRedirects;
  const redirect =
    redirects &&
    (redirects.zsh
      ? /&>>?[!|]?|\d?(?:>>?&?[!|]?|<(?!<)[>&]?)/uy
      : /&>>?|\d*(?:>[>&|]?|<(?!<)[>&]?)/uy);
  let dollarBoundary = redirects ? /[ \t<>&]/u : /[ \t]/u;
  let redirectTarget = false;
  const backslashEscapes = syntax !== "command";
  const tokens: string[] = [];
  let buf = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let wordStarted = false;

  const pushToken = () => {
    if (buf.length > 0 || ((rejectShellSyntax || syntax === "prompt") && wordStarted)) {
      if (!redirectTarget) {
        tokens.push(buf);
      }
      redirectTarget = false;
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
        if (rejectShellSyntax && quote === '"' && ((ch === "$" && next !== '"') || ch === "`")) {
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
    if (redirect && ((!wordStarted && !redirectTarget) || /[<>&]/u.test(ch))) {
      redirect.lastIndex = i;
      if (redirect.test(raw)) {
        pushToken();
        if (redirectTarget) {
          return null;
        }
        redirectTarget = true;
        dollarBoundary = /[ \t<>&;\n]/u;
        redirects.onRedirect();
        i = redirect.lastIndex - 1;
        continue;
      }
    }
    if (redirect && (ch === ";" || ch === "\n")) {
      if (ch === "\n" && !tokens.length && !wordStarted && !redirectTarget) {
        continue;
      }
      if (
        !raw
          .slice(i + 1)
          .split("\n")
          .every((line) => /^[ \t]*(?:#.*)?$/u.test(line))
      ) {
        return null;
      }
      break;
    }
    if (syntax === "shell" && ch === "#" && (rejectShellSyntax ? !wordStarted : buf.length === 0)) {
      if (redirect) {
        const end = raw.indexOf("\n", i);
        if (end === -1) {
          break;
        }
        i = end - 1;
        continue;
      }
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
      options?.onUnquotedZshExpansion?.(tokens.length);
    }
    if (
      rejectShellSyntax &&
      ch === "~" &&
      (!options?.allowLiteralTilde || !wordStarted || /[=:]$/u.test(buf))
    ) {
      if (!options?.onUnquotedTilde) {
        return null;
      }
      options.onUnquotedTilde(tokens.length, buf);
    } else if (
      rejectShellSyntax &&
      (/[;&|<>`\r\n(){}]/u.test(ch) ||
        (ch === "$" && i + 1 < raw.length && !dollarBoundary.test(raw.charAt(i + 1))))
    ) {
      return null;
    }
    if (/\s/.test(ch)) {
      if (rejectShellSyntax && ch !== " " && ch !== "\t") {
        return null;
      }
      pushToken();
      continue;
    }
    buf += ch;
    wordStarted = true;
  }

  if (escaped || (!allowUnclosedQuotes && quote)) {
    return null;
  }
  pushToken();
  return redirectTarget ? null : tokens;
}
