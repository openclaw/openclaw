import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { getLineInfo } from "acorn";
import { html, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { validateWidgetScript } from "./widget-script-validation.js";

const JAVASCRIPT_MIME_ESSENCES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

function scriptSourceType(
  attrs: readonly DefaultTreeAdapterTypes.Element["attrs"][number][],
): "script" | "module" | undefined {
  let type: string | undefined;
  for (const attr of attrs) {
    if (attr.name === "src") {
      return undefined;
    }
    if (attr.name === "type") {
      type ??= attr.value.trim().toLowerCase();
    }
  }
  if (type === "module") {
    return "module";
  }
  return !type || JAVASCRIPT_MIME_ESSENCES.has(type) ? "script" : undefined;
}

function collectScriptElements(
  root: DefaultTreeAdapterTypes.ParentNode,
): DefaultTreeAdapterTypes.Element[] {
  const scripts: DefaultTreeAdapterTypes.Element[] = [];
  const visit = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const child of parent.childNodes) {
      if (!("tagName" in child)) {
        continue;
      }
      if (child.tagName === "script") {
        scripts.push(child);
        continue;
      }
      if ("content" in child && child.content) {
        visit(child.content);
      }
      visit(child);
    }
  };
  visit(root);
  return scripts;
}

/**
 * Parses widget HTML/SVG via `parse5` with source locations so script offsets map
 * directly back to the original input without newline normalization.
 *
 * Scope: SVG support covers CDATA-wrapped scripts, opaque CDATA sections, self-closing foreign
 * elements, and foreignObject switching back to HTML rules. Character references inside foreign
 * script text and CDATA sections interleaved with script text are intentionally not rewritten;
 * such input yields an explicit tool error, never a hosted widget with a script that cannot run.
 */
export async function findWidgetScriptSyntaxError(widgetCode: string) {
  const fragment = parseFragment(widgetCode, { sourceCodeLocationInfo: true });
  let scriptIndex = 0;
  for (const script of collectScriptElements(fragment)) {
    const loc = script.sourceCodeLocation;
    if (!loc?.startTag) {
      continue;
    }
    const foreign = script.namespaceURI !== html.NS.HTML;
    // Foreign content honors self-closing start tags; HTML content ignores the slash.
    if (foreign && !loc.endTag && widgetCode[loc.startTag.endOffset - 2] === "/") {
      continue;
    }
    scriptIndex++;
    const sourceType = scriptSourceType(script.attrs);
    if (!sourceType) {
      continue;
    }
    let bodyStart = loc.startTag.endOffset;
    const bodyEnd = loc.endTag ? loc.endTag.startOffset : widgetCode.length;
    let body = widgetCode.slice(bodyStart, bodyEnd);
    const trimmed = body.trim();
    if (foreign && trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
      bodyStart += body.length - body.trimStart().length + "<![CDATA[".length;
      body = trimmed.slice("<![CDATA[".length, -"]]>".length);
    }
    const error = await validateWidgetScript({ body, sourceType });
    if (error) {
      const offset = bodyStart + error.pos;
      const { line, column } = getLineInfo(widgetCode, offset);
      const snippet = truncateUtf16Safe(
        (widgetCode.slice(offset - column).split(/[\r\n\u2028\u2029]/u, 1)[0] ?? "").trim(),
        160,
      );
      return {
        message: error.message,
        line,
        column,
        snippet,
        scriptIndex,
      };
    }
  }
  return undefined;
}
