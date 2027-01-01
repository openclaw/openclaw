const traceIcons = ["📊", "🛠️", "📖", "📝", "🔍", "🔎", "⚙️"];

export function createTraceLineHeads() {
  const icons = traceIcons.flatMap((icon) => [[icon], ["⚠️", icon]]);
  const channels = ["tool call", "tool result", "function call"].flatMap((name) =>
    ["", "-", "_", " "].flatMap((separator) =>
      [":", "="].map((delimiter) => [name.replace(" ", separator), delimiter]),
    ),
  );
  return [...icons, ...channels].flatMap((parts) => [parts, [">", ...parts]]);
}

const tracePattern = [
  `(?:⚠️\\s*)?(?:${traceIcons.join("|")})${/\s*(?:Session Status|Exec|Read|Edit|Write|Patch|Search|Open|Click|Find|Screenshot|Update Plan|Tool Call|Tool Result|Function Call|Shell|Command)\s*:/.source}`,
  /⚠️\s*🛠️\s+(?:(?:Exec|Bash)\s+failed(?:(?:\s+\(exit\s+-?\d+\))|(?:\s*:[^\r\n]*))?|\S[^\r\n]*\s+\(agent\)`{0,2}\s+failed(?:\s*:[^\r\n]*)?)\s*$/
    .source,
  /🛠️\s*(?:(?:(?:elevated|pty)\b\s*(?:·|,)\s*)+)?(?:`{1,2}\s*\S|(?:run|check|fetch|pull|push|view|show|list|switch|create|merge|rebase|stage|restore|reset|stash|search|find|print|copy|move|remove|install|start|cd|git|pnpm|npm|yarn|bun|node|python|python3|bash|sh)\b)/
    .source,
  /(?:tool[ _-]?(?:call|result)|function[ _-]?call)\s*[:=]/.source,
].join("|");
export const INTERNAL_TRACE_LINE_RE = new RegExp(`^(?:>\\s*)?(?:${tracePattern})`, "i");
export const INTERNAL_TRACE_HEAD_RE = new RegExp(
  `^[^\\S\\r\\n]*${INTERNAL_TRACE_LINE_RE.source.slice(1)}`,
  "im",
);

export function isInAssistantTraceLine(text: string, index: number): boolean {
  return INTERNAL_TRACE_LINE_RE.test(text.slice(text.lastIndexOf("\n", index) + 1, index).trim());
}
