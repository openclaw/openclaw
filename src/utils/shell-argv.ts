const DOUBLE_QUOTE_ESCAPES = new Set(["\\", '"', "$", "`", "\n", "\r"]);

const lineJoins = String.raw`(?:\\\n)*`;
const fd = String.raw`(?:\d${lineJoins})`;
const fileOperator = String.raw`(?:>${lineJoins}[>&|]?|<(?!${lineJoins}<)${lineJoins}[>&]?)`;
const fileRedirect = new RegExp(`${fd}*${fileOperator}`, "uy");
const dashRedirect = new RegExp(`${fd}?${fileOperator}`, "uy");
const combinedRedirect = new RegExp(`&${lineJoins}>${lineJoins}>?`, "uy");

function startsDollarExpansion(
  raw: string,
  dollar: number,
  quoted: boolean,
  zsh: boolean,
): boolean {
  let index = dollar + 1;
  while (raw.startsWith("\\\n", index)) {
    index += 2;
  }
  const next = raw.charAt(index);
  return (
    /[\w@*#?$!({[-]/u.test(next) ||
    (!quoted && (next === "'" || next === '"')) ||
    (zsh && /[+=^~\p{L}]/u.test(next))
  );
}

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
  fileRedirects?: {
    shell: string;
    onUnsupported: () => void;
    onRedirect: () => void;
    expansion: (
      start: number,
      argvIndex?: number,
    ) => { end: number; literal?: string | null } | undefined;
  };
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
  const zsh = options?.fileRedirects?.shell === "zsh";
  const redirect =
    redirects &&
    (zsh
      ? /&>>?[!|]?|\d?(?:>>?&?[!|]?|<(?!<)[>&]?)/uy
      : redirects.shell === "dash"
        ? dashRedirect
        : fileRedirect);
  let requiresRedirect = false;
  let sawRedirect = false;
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
      if (!redirect) {
        return null;
      }
      requiresRedirect = true;
      if (raw[i + 1] === "\r") {
        buf += quote ? "\\\r" : "\r";
        wordStarted = true;
      }
      i += 1;
      continue;
    }
    if (redirects && quote !== "'" && (ch === "$" || ch === "`")) {
      const span = redirects.expansion(i, redirectTarget ? undefined : tokens.length);
      if (span) {
        buf += span.literal ?? raw.slice(i, span.end);
        wordStarted = true;
        i = span.end - 1;
        requiresRedirect = true;
        continue;
      }
    }
    if (rejectShellSyntax && quote !== "'" && ch === "$") {
      const next = raw.charAt(i + 1);
      if (quote ? next !== '"' : next && !/[ \t]/u.test(next)) {
        if (!redirects || startsDollarExpansion(raw, i, quote === '"', zsh)) {
          return null;
        }
        requiresRedirect = true;
      }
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
        if (rejectShellSyntax && quote === '"' && ch === "`") {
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
      const operator = ch === "&" && !zsh ? combinedRedirect : redirect;
      operator.lastIndex = i;
      const match = operator.exec(raw);
      if (match) {
        if (
          redirects &&
          !zsh &&
          redirects.shell !== "bash" &&
          (ch === "&" || /^\d\d/u.test(match[0].replaceAll("\\\n", "")))
        ) {
          redirects.onUnsupported();
          return null;
        }
        pushToken();
        if (redirectTarget) {
          return null;
        }
        redirectTarget = true;
        sawRedirect = true;
        i = operator.lastIndex - 1;
        continue;
      }
    }
    if (redirect && (ch === ";" || ch === "\n")) {
      if (ch === "\n" && !tokens.length && !wordStarted && !redirectTarget) {
        continue;
      }
      if (!/^(?:[ \t\n]|\\\n|#[^\n]*(?:\n|$))*$/u.test(raw.slice(i + 1))) {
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
    const checkArgv = rejectShellSyntax && !redirectTarget;
    if (
      checkArgv &&
      redirects &&
      (ch === "~" || (zsh && ch === "=")) &&
      /[^\S \t\n]/u.test(raw[i - 1] ?? "")
    ) {
      return null;
    }
    if (checkArgv && /[*?[]/u.test(ch)) {
      if (!options?.onUnquotedGlob) {
        return null;
      }
      options.onUnquotedGlob(tokens.length);
    }
    if (
      checkArgv &&
      (ch === "#" ||
        ch === "^" ||
        (ch === "=" &&
          (!wordStarted || raw[i - 1] === "=" || (buf.endsWith(":") && buf.includes("=")))))
    ) {
      options?.onUnquotedZshExpansion?.(tokens.length);
    }
    if (
      checkArgv &&
      ch === "~" &&
      (!options?.allowLiteralTilde || !wordStarted || /[=:]$/u.test(buf))
    ) {
      if (!options?.onUnquotedTilde) {
        return null;
      }
      options.onUnquotedTilde(tokens.length, buf);
    } else if (rejectShellSyntax && /[;&|<>`\n(){]/u.test(ch)) {
      return null;
    }
    if (ch === " " || ch === "\t" || (!rejectShellSyntax && /\s/u.test(ch))) {
      pushToken();
      continue;
    }
    if (rejectShellSyntax && /[}\s]/u.test(ch)) {
      if (!redirect) {
        return null;
      }
      requiresRedirect = true;
    }
    buf += ch;
    wordStarted = true;
  }

  if (escaped || (!allowUnclosedQuotes && quote) || (requiresRedirect && !sawRedirect)) {
    return null;
  }
  pushToken();
  if (redirectTarget) {
    return null;
  }
  if (sawRedirect && redirects) {
    redirects.onRedirect();
  }
  return tokens;
}
