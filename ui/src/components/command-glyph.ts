import type { IconAttributes, IconNode } from "./icon-data-types.ts";
import { iconData, type IconName } from "./icon-data.ts";

/**
 * One glyph per command, everywhere it appears: the slash and `$` menu rows, the composer pill,
 * the queue pill and the sent-message pill. Skills always draw sparkles; registered (native,
 * tool and plugin) commands draw their catalog icon, falling back to a terminal.
 */
export function commandGlyph(command: {
  source?: "native" | "plugin" | "skill";
  icon?: IconName;
}): IconName {
  return command.source === "skill" ? "sparkles" : (command.icon ?? "terminal");
}

/** Menu rows draw command glyphs at this stroke; pills match it exactly. */
export const COMMAND_GLYPH_STROKE = 1.6;

export function isIconName(value: unknown): value is IconName {
  return typeof value === "string" && Object.hasOwn(iconData, value);
}

const masks = new Map<IconName, string>();
/** The same SVG mask the menu rows use, at the shared command stroke. */
export function commandGlyphMask(name: IconName): string {
  let mask = masks.get(name);
  if (!mask) {
    const data = iconData[name];
    const attributes = (values: IconAttributes) =>
      Object.entries(values)
        .map(([attribute, value]) => ` ${attribute}="${value}"`)
        .join("");
    const node = ([tag, values, children]: IconNode): string =>
      `<${tag}${attributes(values)}>${children?.map(node).join("") ?? ""}</${tag}>`;
    mask = `url("data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg"${attributes({
        ...data.attributes,
        stroke: "black",
        "stroke-width": COMMAND_GLYPH_STROKE,
      })}>${data.children.map(node).join("")}</svg>`,
    )}")`;
    masks.set(name, mask);
  }
  return mask;
}

const installed = new WeakMap<HTMLStyleElement, Set<IconName>>();
/**
 * Sent-message pills are sanitized Markdown HTML (no inline styles), so each glyph they use gets
 * one document rule keyed by `data-skill-icon`. Installed lazily, once per icon and stylesheet.
 */
export function ensureSentCommandGlyph(
  name: IconName,
  doc: Document | undefined = globalThis.document,
) {
  if (!doc?.head) {
    return;
  }
  let style = doc.getElementById("openclaw-command-glyphs") as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = "openclaw-command-glyphs";
    doc.head.append(style);
  }
  let names = installed.get(style);
  if (!names) {
    names = new Set();
    installed.set(style, names);
  }
  if (names.has(name)) {
    return;
  }
  names.add(name);
  style.append(
    `.chat-skill-reference[data-skill-icon="${name}"]::before{--file-glyph:${commandGlyphMask(name)}}\n`,
  );
}
