const MARKDOWN_HTML_TAG_RE =
  // oxlint-disable-next-line eslint/no-control-regex -- Preserve markdown-it's exact ASCII control-byte exclusion.
  /^(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\s*=\s*(?:[^"'=<>`\x00-\x20]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>|<!---?>|<!--(?:[^-]|-[^-]|--[^>])*-->|<\?[\s\S]*?\?>|<![A-Za-z][^>]*>|<!\[CDATA\[[\s\S]*?\]\]>)/;

export function matchMarkdownHtmlTag(source: string): string | undefined {
  return MARKDOWN_HTML_TAG_RE.exec(source)?.[0];
}

export type HtmlTagToken = {
  raw: string;
  start: number;
  end: number;
  name: string;
  closing: boolean;
  selfClosing: boolean;
};

export function* tokenizeHtmlTags(html: string): Generator<HtmlTagToken> {
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor);
    if (start < 0) {
      return;
    }
    const raw = matchMarkdownHtmlTag(html.slice(start));
    if (!raw) {
      cursor = start + 1;
      continue;
    }
    const closing = raw.startsWith("</");
    const end = start + raw.length;
    let nameEnd = closing ? 2 : 1;
    while (nameEnd < raw.length) {
      const code = raw.charCodeAt(nameEnd);
      const isAsciiLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      const isDigit = code >= 48 && code <= 57;
      if (!isAsciiLetter && !isDigit && code !== 45) {
        break;
      }
      nameEnd += 1;
    }
    const name = raw.slice(closing ? 2 : 1, nameEnd).toLowerCase();
    if (!name) {
      cursor = end;
      continue;
    }
    yield {
      raw,
      start,
      end,
      name,
      closing,
      selfClosing: !closing && raw.endsWith("/>"),
    };
    cursor = end;
  }
}
