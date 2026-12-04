// The one URL-pattern matcher of the browser tool: `wait --url` on every
// driver and `responsebody`. Globs follow Playwright's URL glob syntax so that
// patterns written for managed profiles keep their meaning, but the URL is
// matched by a left-to-right sweep over reachable cursor positions instead of
// a backtracking RegExp: the page chooses its own URL, and each pattern token
// costs one pass over it.

type GlobToken =
  | { kind: "literal"; text: string }
  // `*`: any run of characters without `/`.
  | { kind: "star" }
  // `**`: any run of characters.
  | { kind: "globstar" }
  // `/**/`: zero or more whole path segments (`((.+/)|)` in Playwright).
  | { kind: "segments" }
  // `{a,b}`: one of the alternatives.
  | { kind: "group"; alternatives: GlobToken[][] };

function pushLiteral(tokens: GlobToken[], text: string): void {
  const last = tokens.at(-1);
  if (last?.kind === "literal") {
    last.text += text;
  } else {
    tokens.push({ kind: "literal", text });
  }
}

// Mirrors Playwright's globToRegexPattern. `{a,b}` groups and `\` escapes are
// Playwright syntax only; other callers have always read them literally.
// Malformed groups, which Playwright refuses, return undefined so the caller
// can read braces literally.
function tokenizeGlob(glob: string, playwright: boolean): GlobToken[] | undefined {
  const tokens: GlobToken[] = [];
  let group: GlobToken[][] | undefined;
  let current = tokens;
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob.charAt(i);
    if (playwright && char === "\\" && i + 1 < glob.length) {
      i += 1;
      pushLiteral(current, glob.charAt(i));
      continue;
    }
    if (char === "*") {
      const charBefore = glob[i - 1];
      let stars = 1;
      while (glob[i + 1] === "*") {
        stars += 1;
        i += 1;
      }
      if (stars === 1) {
        current.push({ kind: "star" });
      } else if (glob[i + 1] !== "/") {
        current.push({ kind: "globstar" });
      } else {
        i += 1;
        if (charBefore === "/") {
          current.push({ kind: "segments" });
        } else {
          current.push({ kind: "globstar" });
          pushLiteral(current, "/");
        }
      }
      continue;
    }
    if (playwright && char === "{") {
      if (group) {
        return undefined;
      }
      current = [];
      group = [current];
      continue;
    }
    if (playwright && char === "}") {
      if (!group) {
        return undefined;
      }
      tokens.push({ kind: "group", alternatives: group });
      group = undefined;
      current = tokens;
      continue;
    }
    if (group && char === ",") {
      current = [];
      group.push(current);
      continue;
    }
    pushLiteral(current, char);
  }
  return group ? undefined : tokens;
}

// Mirrors Playwright's resolveGlobBase without a baseURL: a pattern that is an
// absolute URL is normalized like the page URL (lower-case scheme and host,
// default port dropped, `/` path for a bare origin), with glob segments kept.
function normalizeGlobBase(pattern: string): string {
  if (pattern.startsWith("*")) {
    return pattern;
  }
  const value = pattern.replaceAll(/\\\\\?/g, "?");
  if (/^(?:about|data|chrome|edge|file):/.test(value)) {
    return value;
  }
  const placeholders = new Map<string, string>();
  const placeholder = (original: string, replacement: string) => {
    if (!original) {
      return "";
    }
    placeholders.set(replacement, original);
    return replacement;
  };
  const relative = value
    .split("/")
    .map((segment, index) => {
      if (segment === "." || segment === ".." || segment === "") {
        return segment;
      }
      if (index === 0 && segment.endsWith(":")) {
        return /[*{]/.test(segment) ? placeholder(segment, "http:") : segment;
      }
      if (!/[*?{}\\]/.test(segment)) {
        return segment;
      }
      const query = segment.indexOf("?");
      if (query === -1) {
        return placeholder(segment, `$_${index}_$`);
      }
      return (
        placeholder(segment.slice(0, query), `$_${index}_$`) +
        placeholder(segment.slice(query), `?$_${index}_$`)
      );
    })
    .join("/");
  let parsed: URL;
  try {
    parsed = new URL(relative);
  } catch {
    return value;
  }
  let resolved = parsed.toString();
  for (const [token, original] of placeholders) {
    const replacement = parsed.origin.includes(token) ? original.toLowerCase() : original;
    resolved = resolved.replace(token, () => replacement);
  }
  return resolved;
}

// Each step maps the set of reachable cursor positions in `url` to the set
// after the token, in one or a few passes over the URL.
function stepToken(token: GlobToken, url: string, reach: Uint8Array): Uint8Array {
  const next = new Uint8Array(url.length + 1);
  if (token.kind === "group") {
    for (const alternative of token.alternatives) {
      const reached = stepTokens(alternative, url, reach);
      for (let pos = 0; pos <= url.length; pos += 1) {
        if (reached[pos] === 1) {
          next[pos] = 1;
        }
      }
    }
    return next;
  }
  if (token.kind === "literal") {
    const width = token.text.length;
    for (let pos = url.indexOf(token.text); pos !== -1; pos = url.indexOf(token.text, pos + 1)) {
      if (reach[pos]) {
        next[pos + width] = 1;
      }
    }
    return next;
  }
  let seen = false;
  for (let pos = 0; pos <= url.length; pos += 1) {
    if (token.kind === "segments") {
      // Any run that ends in `/`, after a reachable cursor. Playwright's
      // `((.+/)|)` also needs one character first; accepting `//` keeps
      // existing-session matches for empty path segments.
      seen ||= pos >= 1 && reach[pos - 1] === 1;
      next[pos] = reach[pos] === 1 || (seen && url[pos - 1] === "/") ? 1 : 0;
    } else {
      const carried =
        pos > 0 && next[pos - 1] === 1 && (token.kind === "globstar" || url[pos - 1] !== "/");
      next[pos] = reach[pos] === 1 || carried ? 1 : 0;
    }
  }
  return next;
}

function stepTokens(tokens: readonly GlobToken[], url: string, reach: Uint8Array): Uint8Array {
  let current = reach;
  for (const token of tokens) {
    current = stepToken(token, url, current);
  }
  return current;
}

// `playwright` keeps the rules of Playwright's string patterns for managed
// waits: `{a,b}` groups and `\` escapes, a lone `*` that stays within one
// segment, and a full URL without glob syntax that matches only that URL, so a
// wait for `https://host/` does not return at once on `https://host/login`.
// Existing-session waits and responsebody keep their own rules: a pattern
// without `*` matches as a substring, and `*` alone matches any URL.
export function matchBrowserUrlPattern(
  pattern: string,
  url: string,
  options: { playwright?: boolean } = {},
): boolean {
  const playwright = options.playwright === true;
  const trimmedPattern = pattern.trim();
  if (!trimmedPattern) {
    return false;
  }
  if (trimmedPattern === url || (!playwright && trimmedPattern === "*")) {
    return true;
  }
  const glob = normalizeGlobBase(trimmedPattern);
  const tokens = tokenizeGlob(glob, playwright) ?? tokenizeGlob(glob, false) ?? [];
  const first = tokens[0];
  if (tokens.length <= 1 && (first === undefined || first.kind === "literal")) {
    if (first?.text === url) {
      return true;
    }
    // A fragment such as `/dash` or `example.com` matches as a substring.
    return (
      !(playwright && /^[a-z][a-z\d+.-]*:\/\//i.test(trimmedPattern)) &&
      url.includes(trimmedPattern)
    );
  }
  const start = new Uint8Array(url.length + 1);
  start[0] = 1;
  return stepTokens(tokens, url, start)[url.length] === 1;
}
