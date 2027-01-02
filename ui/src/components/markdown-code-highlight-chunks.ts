export const CODE_PREVIEW_LINE_COUNT = 7;

export type CodeHighlightOp = number | string;
export type CodeHighlightChunk = { ops: CodeHighlightOp[]; to: number };
export type CodeHighlightRequest = { id: number; source: string; language: string };
export type CodeHighlightReply = {
  id: number;
  classes: string[];
  chunks: CodeHighlightChunk[] | null;
  previewEnd: number;
  highlighted: boolean;
};

const HIGHLIGHT_TOKEN_RE =
  /<span class="([^"]*)">|<\/span>|&(?:amp|lt|gt|quot|#x27|#39);|\n|[^<&\n]+|[<&]/gu;

const ENTITY_TEXT: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
};

export function splitCodeHighlightHtml(html: string) {
  const classes: string[] = [];
  const classIds = new Map<string, number>();
  const chunks: CodeHighlightChunk[] = [];
  const scopes: number[] = [];
  let ops: CodeHighlightOp[] = [];
  let from = 0;
  let offset = 0;
  let spans = 0;
  let lines = 0;
  let previewEnd: number | undefined;

  const pushText = (text: string) => {
    const last = ops.length - 1;
    if (last >= 0 && typeof ops[last] === "string") {
      ops[last] += text;
    } else {
      ops.push(text);
    }
  };

  const flush = () => {
    if (offset === from) {
      return;
    }
    let remaining = scopes.length;
    while (remaining > 0) {
      ops.push(-1);
      remaining -= 1;
    }
    chunks.push({ ops, to: offset });
    ops = scopes.slice();
    spans = scopes.length;
    from = offset;
  };

  for (const match of html.matchAll(HIGHLIGHT_TOKEN_RE)) {
    const part = match[0];
    const spanClass = match[1];
    if (spanClass !== undefined) {
      if (spans >= 128) {
        flush();
      }
      let classId = classIds.get(spanClass);
      if (classId === undefined) {
        classId = classes.length;
        classes.push(spanClass);
        classIds.set(spanClass, classId);
      }
      scopes.push(classId);
      ops.push(classId);
      spans += 1;
    } else if (part === "</span>") {
      if (scopes.length > 0) {
        scopes.pop();
        ops.push(-1);
      }
    } else {
      const text = part.charCodeAt(0) === 0x26 ? (ENTITY_TEXT[part] ?? part) : part;
      pushText(text);
      offset += text.length;
      if (part === "\n" && ++lines === CODE_PREVIEW_LINE_COUNT) {
        previewEnd = offset;
        flush();
      } else if (offset - from >= 2_048) {
        flush();
      }
    }
  }
  flush();
  return { classes, chunks, previewEnd: previewEnd ?? offset };
}
