import { parseWindowsNativeArguments } from "../process/windows-command-line.js";
import { assertNoCmdLineBreak } from "./cmd-set.js";

export function quoteCmdScriptArg(
  value: string,
  options: { delayedExpansion?: boolean } = {},
): string {
  assertNoCmdLineBreak(value, "Command argument");
  const quoted = value.replace(/%/g, "%%");
  const escaped = options.delayedExpansion === false ? quoted : quoted.replace(/!/g, "^!");
  if (value && !/[ \t"&|<>^()%!]/g.test(value)) {
    return escaped;
  }
  return `"${escaped.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, "$&$&")}"`;
}

export function parseCmdScriptCommandLine(value: string): string[] {
  return parseWindowsNativeArguments(value).map((argument) =>
    argument.replace(/\^!/g, "!").replace(/%%/g, "%"),
  );
}

export function stripTrailingCmdRedirections(
  commandLine: string,
  observeArgs?: (
    spans: readonly { start: number; end: number }[],
    outputPaths: readonly string[],
  ) => void,
): string | null {
  const tokens: { start: number; end: number; redirect?: string }[] = [];
  if (/[\r\n]|(?:^|[^\\])(?:\\\\)*\\"/.test(commandLine)) {
    return null;
  }
  for (let index = 0; index < commandLine.length;) {
    if (/[ \t]/.test(commandLine.charAt(index))) {
      index++;
      continue;
    }
    let start = index;
    const operator = commandLine[index];
    if (operator === ">" || operator === "<") {
      const previous = tokens.at(-1);
      if (previous && !previous.redirect && previous.end === index) {
        const word = commandLine.slice(previous.start, previous.end);
        if (/\d$/.test(word)) {
          if (!/^\d$/.test(word)) {
            return null;
          }
          start = previous.start;
          tokens.pop();
        }
      }
      index++;
      let redirect: "<" | ">" | ">>" | ">&" = operator;
      if (operator === ">" && commandLine[index] === ">") {
        redirect = ">>";
        index++;
      }
      if (redirect === ">" && commandLine[index] === "&") {
        if (!/[0-9]/.test(commandLine[index + 1] ?? "")) {
          return null;
        }
        redirect = ">&";
        index += 2;
      }
      tokens.push({ start, end: index, redirect });
      continue;
    }
    let quoted = false;
    while (index < commandLine.length) {
      const char = commandLine.charAt(index);
      if (char === "^" && (!quoted || commandLine[index + 1] === '"')) {
        return null;
      }
      if (char === '"') {
        quoted = !quoted;
      } else if (!quoted) {
        if ("&|()".includes(char)) {
          return null;
        }
        if (/[ \t<>]/.test(char)) {
          break;
        }
      }
      index++;
    }
    if (quoted) {
      return null;
    }
    tokens.push({ start, end: index });
  }

  const firstRedirect = tokens.findIndex((token) => token.redirect !== undefined);
  const firstToken = tokens[firstRedirect];
  if (!firstToken) {
    observeArgs?.(tokens, []);
    return commandLine;
  }
  const outputPaths: string[] = [];
  for (let index = firstRedirect; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token?.redirect) {
      return null;
    }
    if (token.redirect === ">&") {
      continue;
    }
    const target = tokens[++index];
    if (!target || target.redirect) {
      return null;
    }
    const value = commandLine.slice(target.start, target.end);
    if (
      (value.includes('"') && !/^"[^"]+"$/.test(value)) ||
      (!value.includes('"') && /[,;=%!]/.test(value)) ||
      (token.redirect === "<" && !/^(?:NUL|"NUL")$/i.test(value))
    ) {
      return null;
    }
    if (observeArgs && token.redirect !== "<" && !/^(?:NUL|"NUL")$/iu.test(value)) {
      outputPaths.push(value.startsWith('"') ? value.slice(1, -1) : value);
    }
  }
  observeArgs?.(tokens.slice(0, firstRedirect), outputPaths);
  return commandLine.slice(0, firstToken.start);
}
