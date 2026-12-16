import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import type { AgentConfig } from "../config/types.agents.js";
import { escapeHtml } from "../shared/html-escape.js";

export type PublicSessionCard = {
  title: string;
  quote?: string;
  publicCard?: AgentConfig["publicCard"];
  agentName?: string;
  messageCount: number;
  status?: "Done" | "Running" | "Failed";
  host: string;
  durationMinutes?: number;
  repoSlug?: string;
  worktree?: {
    branch: string;
    additions?: number;
    deletions?: number;
    files?: number;
    prState?: "Merged" | "Open" | "Draft" | "Closed";
    checks?: string;
  };
};

const COLORS = {
  background: "#141413",
  panel: "#1F1F1D",
  text: "#F1EFE8",
  muted: "#B4B2A9",
  red: "#E24B4A",
  green: "#9BC99A",
  line: "#383834",
};

type CardFont = { family: string; path: string; measure: (text: string, size: number) => number };

function readFont(url: URL, family: string): CardFont {
  const data = readFileSync(url);
  const tables = new Map<string, number>();
  for (let i = 0; i < data.readUInt16BE(4); i += 1) {
    const offset = 12 + i * 16;
    tables.set(data.toString("ascii", offset, offset + 4), data.readUInt32BE(offset + 8));
  }
  const table = (name: string) => {
    const offset = tables.get(name);
    if (offset === undefined) {
      throw new Error(`Session card font is missing ${name}`);
    }
    return offset;
  };
  const units = data.readUInt16BE(table("head") + 18);
  const metrics = data.readUInt16BE(table("hhea") + 34);
  const hmtx = table("hmtx");
  const cmap = table("cmap");
  let mapping = 0;
  for (let i = 0; i < data.readUInt16BE(cmap + 2); i += 1) {
    const record = cmap + 4 + i * 8;
    const platform = data.readUInt16BE(record);
    if (platform !== 0 && platform !== 3) {
      continue;
    }
    const candidate = cmap + data.readUInt32BE(record + 4);
    const format = data.readUInt16BE(candidate);
    if (format === 4) {
      mapping = candidate;
      break;
    }
  }
  if (!mapping) {
    throw new Error("Session card font has no Unicode character map");
  }
  const glyphFor = (point: number) => {
    const segments = data.readUInt16BE(mapping + 6) / 2;
    const ends = mapping + 14;
    const starts = ends + segments * 2 + 2;
    const deltas = starts + segments * 2;
    const ranges = deltas + segments * 2;
    for (let i = 0; i < segments; i += 1) {
      if (point > data.readUInt16BE(ends + i * 2)) {
        continue;
      }
      const start = data.readUInt16BE(starts + i * 2);
      if (point < start) {
        return 0;
      }
      const delta = data.readInt16BE(deltas + i * 2);
      const range = data.readUInt16BE(ranges + i * 2);
      if (!range) {
        return (point + delta) & 0xffff;
      }
      const glyph = data.readUInt16BE(ranges + i * 2 + range + (point - start) * 2);
      return glyph ? (glyph + delta) & 0xffff : 0;
    }
    return 0;
  };
  return {
    family,
    path: fileURLToPath(url),
    measure(text, size) {
      let width = 0;
      for (const character of text) {
        const glyph = glyphFor(character.codePointAt(0) ?? 0);
        width += data.readUInt16BE(hmtx + Math.min(glyph, metrics - 1) * 4);
      }
      return (width * size) / units;
    },
  };
}

let fonts: { regular: CardFont; bold: CardFont; serif: CardFont; mono: CardFont } | undefined;
function cardFonts() {
  fonts ??= {
    regular: readFont(new URL("./assets/session-card/Lato-Regular.ttf", import.meta.url), "Lato"),
    bold: readFont(new URL("./assets/session-card/Lato-Bold.ttf", import.meta.url), "Lato"),
    serif: readFont(
      new URL("./assets/session-card/InstrumentSerif-Regular.ttf", import.meta.url),
      "Instrument Serif",
    ),
    mono: readFont(
      new URL("./assets/session-card/IBMPlexMono-Regular.ttf", import.meta.url),
      "IBM Plex Mono",
    ),
  };
  return fonts;
}

function cappedText(value: string, limit: number): string {
  const characters = Array.from(value.slice(0, limit * 2));
  const text = characters
    .slice(0, limit)
    .join("")
    .replace(/[\p{Cc}\p{Cs}\ufffe\uffff]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return characters.length > limit ? `${text}…` : text;
}

function ellipsize(text: string, font: CardFont, size: number, width: number): string {
  const characters = Array.from(text.replace(/…$/u, "").trimEnd());
  while (characters.length && font.measure(`${characters.join("")}…`, size) > width) {
    characters.pop();
  }
  return `${characters.join("").trimEnd()}…`;
}

function lines(
  text: string,
  font: CardFont,
  size: number,
  width: number,
  maxLines: number,
): string[] {
  const result: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && font.measure(`${line} ${word}`, size) <= width) {
      line += ` ${word}`;
      continue;
    }
    if (line) {
      result.push(line);
      line = "";
    }
    if (result.length === maxLines) {
      result[maxLines - 1] = ellipsize(result[maxLines - 1]!, font, size, width);
      return result;
    }
    for (const character of word) {
      if (line && font.measure(line + character, size) > width) {
        result.push(line);
        line = "";
        if (result.length === maxLines) {
          result[maxLines - 1] = ellipsize(result[maxLines - 1]!, font, size, width);
          return result;
        }
      }
      line += character;
    }
  }
  if (line) {
    result.push(line);
  }
  return result;
}

function textLine(
  text: string,
  x: number,
  y: number,
  font: CardFont,
  size: number,
  options: { color?: string; bold?: boolean; anchor?: "end" | "middle" } = {},
): string {
  return `<text x="${x}" y="${y}" font-family="${font.family}" font-size="${size}" fill="${options.color ?? COLORS.text}"${options.bold ? ' font-weight="700"' : ""}${options.anchor ? ` text-anchor="${options.anchor}"` : ""}>${escapeHtml(text)}</text>`;
}

function textBlock(
  text: string,
  x: number,
  y: number,
  font: CardFont,
  size: number,
  width: number,
  maxLines: number,
  lineHeight: number,
  options: Parameters<typeof textLine>[5] = {},
): string {
  return lines(text, font, size, width, maxLines)
    .map((line, index) => textLine(line, x, y + index * lineHeight, font, size, options))
    .join("");
}

function mark(x: number, y: number, size = 32): string {
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 120 120"><path fill="${COLORS.red}" d="M60 10C30 10 15 35 15 55C15 75 30 95 45 100V110H55V100C55 100 60 102 65 100V110H75V100C90 95 105 75 105 55C105 35 90 10 60 10ZM20 45C5 40 0 50 5 60C10 70 20 65 25 55C28 48 25 45 20 45ZM100 45C115 40 120 50 115 60C110 70 100 65 95 55C92 48 95 45 100 45Z"/><path d="M45 15Q35 5 30 8M75 15Q85 5 90 8" fill="none" stroke="${COLORS.red}" stroke-width="5" stroke-linecap="round"/><circle cx="45" cy="35" r="6" fill="${COLORS.background}"/><circle cx="75" cy="35" r="6" fill="${COLORS.background}"/></svg>`;
}

function integer(value: number): string {
  return new Intl.NumberFormat("en-US").format(Math.max(0, Math.floor(value)));
}

function pill(label: string, x: number, y: number, color: string, icon = ""): string {
  const { regular } = cardFonts();
  const width = regular.measure(label, 20) + 32 + (icon ? 28 : 0);
  return `<rect x="${x}" y="${y}" width="${width}" height="40" rx="20" fill="${color}" fill-opacity=".12" stroke="${color}" stroke-opacity=".3"/>${icon}${textLine(label, x + 16 + (icon ? 28 : 0), y + 27, regular, 20, { color })}`;
}

function receipt(
  card: PublicSessionCard,
  worktree: NonNullable<PublicSessionCard["worktree"]>,
): string {
  const { regular, bold, mono } = cardFonts();
  let svg = `<rect width="10" height="630" fill="${COLORS.red}"/><rect x="684" width="516" height="630" fill="${COLORS.panel}"/>`;
  svg += mark(62, 57);
  svg += textLine("OpenClaw · Public session", 108, 81, regular, 21, { color: COLORS.muted });
  svg += textBlock(cappedText(card.title, 280), 62, 174, bold, 46, 564, 3, 55, { bold: true });
  const source = [cappedText(card.repoSlug ?? "", 120), cappedText(worktree.branch, 140)]
    .filter(Boolean)
    .join(" · ");
  svg += textBlock(source, 62, 357, mono, 19, 562, 2, 28, { color: COLORS.muted });
  if (worktree.prState) {
    const color =
      worktree.prState === "Merged"
        ? "#BCABE6"
        : worktree.prState === "Open"
          ? COLORS.green
          : COLORS.muted;
    const icon = `<g transform="translate(78 535)" fill="none" stroke="${color}" stroke-width="1.8"><circle cx="3" cy="3" r="2.5"/><circle cx="3" cy="17" r="2.5"/><circle cx="15" cy="17" r="2.5"/><path d="M3 6V14M15 14V8C15 5 12 3 9 3M9 0V6"/></g>`;
    svg += pill(worktree.prState, 62, 524, color, icon);
  }
  const agent = cappedText(card.agentName ?? "", 100);
  if (agent) {
    const x = worktree.prState ? 62 + regular.measure(worktree.prState, 20) + 78 : 62;
    svg += textBlock(`by ${agent}`, x, 551, regular, 20, 626 - x, 1, 24, { color: COLORS.muted });
  }
  svg += textLine("Changes", 734, 106, regular, 21, { color: COLORS.muted });
  const additions = worktree.additions === undefined ? "" : `+${integer(worktree.additions)}`;
  const deletions = worktree.deletions === undefined ? "" : `−${integer(worktree.deletions)}`;
  const numberWidth = bold.measure(
    additions + (additions && deletions ? "  " : "") + deletions,
    48,
  );
  const numberSize = Math.min(48, (414 / Math.max(1, numberWidth)) * 48);
  if (additions) {
    svg += textLine(additions, 734, 178, bold, numberSize, { bold: true, color: COLORS.green });
  }
  if (deletions) {
    svg += textLine(
      deletions,
      734 + (additions ? bold.measure(`${additions}  `, numberSize) : 0),
      178,
      bold,
      numberSize,
      { bold: true, color: COLORS.red },
    );
  }
  if (worktree.files !== undefined) {
    svg += textLine(`${integer(worktree.files)} files`, 734, 222, regular, 23, {
      color: COLORS.muted,
    });
  }
  svg += `<path d="M734 267H1148" stroke="${COLORS.line}"/>`;
  svg += textLine("Session", 734, 316, regular, 21, { color: COLORS.muted });
  const session = `${integer(card.messageCount)} messages${card.durationMinutes === undefined ? "" : ` · ${integer(card.durationMinutes)} min`}`;
  svg += textBlock(session, 734, 363, regular, 27, 414, 2, 34);
  const checks = cappedText(worktree.checks ?? "", 140);
  if (checks) {
    svg += `<path d="M734 423H1148" stroke="${COLORS.line}"/>`;
    svg += textLine("Checks", 734, 472, regular, 21, { color: COLORS.muted });
    svg += textBlock(checks, 734, 516, regular, 24, 414, 2, 30);
  }
  return svg;
}

function cardForeground(background: string): string {
  const linear = (start: number) => {
    const value = Number.parseInt(background.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  return luminance > 0.179 ? "#000000" : "#ffffff";
}

function publicImage(source?: string): string | undefined {
  if (!source) {
    return undefined;
  }
  const uri = escapeHtml(source);
  const sample = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64"><image width="64" height="64" xlink:href="${uri}"/></svg>`,
    { font: { loadSystemFonts: false } },
  ).render();
  return sample.pixels.some((byte) => byte !== 0) ? uri : undefined;
}

function headlineBackground(background?: string): string {
  if (background) {
    return `<rect width="1200" height="630" fill="${escapeHtml(background)}"/>`;
  }
  return [
    "<defs>",
    '<radialGradient id="coral"><stop stop-color="#ad3922" stop-opacity=".33"/><stop offset="1" stop-color="#a8341e" stop-opacity="0"/></radialGradient>',
    '<radialGradient id="mist"><stop stop-color="#e0ded5" stop-opacity=".18"/><stop offset="1" stop-color="#dfd6c9" stop-opacity="0"/></radialGradient>',
    '<pattern id="texture" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(24)"><circle cx="3" cy="3" r="2" fill="#0c0d0d" opacity=".29"/></pattern>',
    '</defs><rect width="1200" height="630" fill="#0c0d0d"/>',
    '<ellipse cx="997" cy="131" rx="505" ry="191" fill="url(#coral)"/>',
    '<ellipse cx="807" cy="109" rx="520" ry="107" transform="rotate(-21 807 109)" fill="url(#mist)"/>',
    '<rect width="1200" height="630" fill="url(#texture)"/>',
  ].join("");
}

function headline(card: PublicSessionCard): string {
  const { regular, bold } = cardFonts();
  const background = card.publicCard?.backgroundColor;
  const color = background ? cardForeground(background) : "#f1f1f2";
  const muted = background ? color : "#c5c8cb";
  const artwork = publicImage(card.publicCard?.artwork);
  const icon = publicImage(card.publicCard?.icon);
  const agent = cappedText(card.agentName ?? "", 100);
  const name = agent || "OpenClaw · Public session";
  const initial = Array.from(agent)[0]?.toLocaleUpperCase("en-US") ?? "";
  const width = artwork ? 550 : 1072;
  const title = cappedText(card.title, 280);
  const quote = cappedText(card.quote ?? "", 500);
  const x = artwork ? 64 : 600;
  const alignment = artwork ? {} : { anchor: "middle" as const };
  const titleWidth = artwork ? width : 800;
  let size = artwork ? 86 : quote ? 92 : 108;
  let rows = lines(title, bold, size, titleWidth, 3);
  while (size > 56 && (rows.length > 2 || rows.join(" ") !== title)) {
    size = Math.max(56, size - 4);
    rows = lines(title, bold, size, titleWidth, 3);
  }
  const quoteFont = artwork ? cardFonts().serif : regular;
  const quotes = lines(quote, quoteFont, 33, width, 3);
  const leading = Math.round(size * 1.06);
  const quoteHeight = quotes.length ? 72 + 39 * (quotes.length - 1) : 0;
  const lastBaseline = Math.max(
    Math.ceil(138 + size * 0.78 + (rows.length - 1) * leading),
    Math.round(324 + (size * 0.67 + (rows.length - 1) * leading - quoteHeight) / 2),
  );
  const footer = [
    `${integer(card.messageCount)} ${card.messageCount === 1 ? "message" : "messages"}`,
    cappedText(card.repoSlug ?? "", 120),
  ]
    .filter(Boolean)
    .join(" · ");
  const host = lines(cappedText(card.host, 120), regular, 24, artwork ? width : 350, 1)[0] ?? "";
  const footerWidth = artwork ? width : width - regular.measure(host, 24) - 36;
  let svg = headlineBackground(background);
  if (artwork) {
    svg += `<image x="632" y="122" width="568" height="508" preserveAspectRatio="xMaxYMax meet" xlink:href="${artwork}"/>`;
  }
  if (icon) {
    svg += `<clipPath id="icon"><circle cx="96" cy="84" r="36"/></clipPath><image x="60" y="48" width="72" height="72" clip-path="url(#icon)" preserveAspectRatio="xMidYMid slice" xlink:href="${icon}"/>`;
  } else if (initial) {
    svg += `<circle cx="96" cy="84" r="36" fill="${color}" fill-opacity=".12" stroke="${color}" stroke-opacity=".38"/>`;
    svg += textLine(initial, 96, 97, bold, 36, { color, bold: true, anchor: "middle" });
  } else {
    if (background) {
      svg += `<circle cx="96" cy="84" r="36" fill="${COLORS.background}"/>`;
    }
    svg += mark(66, 54, 60);
  }
  svg += textBlock(name, 149, 97, bold, 39, 775, 1, 42, { color, bold: true });
  if (card.status) {
    const dot = background
      ? color
      : card.status === "Done"
        ? "#81d8ae"
        : card.status === "Failed"
          ? "#ff795e"
          : "#9ccfff";
    svg += `<circle cx="${1114 - regular.measure(card.status, 32)}" cy="84" r="6" fill="${dot}"/>`;
    svg += textLine(card.status, 1136, 94, regular, 32, { color, anchor: "end" });
  }
  svg += rows
    .map((line, i) =>
      textLine(line, x, lastBaseline - (rows.length - 1 - i) * leading, bold, size, {
        ...alignment,
        color,
        bold: true,
      }),
    )
    .join(" ");
  svg += quotes
    .map((line, i) =>
      textLine(line, x, lastBaseline + 72 + i * 39, quoteFont, 33, { ...alignment, color: muted }),
    )
    .join(" ");
  svg += textLine(
    regular.measure(footer, 24) > footerWidth
      ? ellipsize(footer, regular, 24, footerWidth)
      : footer,
    64,
    artwork ? 546 : 575,
    regular,
    24,
    { color: muted },
  );
  svg += textLine(host, artwork ? 64 : 1136, artwork ? 581 : 575, regular, 24, {
    color: muted,
    anchor: artwork ? undefined : "end",
  });
  return svg;
}

function renderPublicSessionCardSvg(card: PublicSessionCard): string {
  const worktree = card.worktree;
  const hasChanges =
    worktree &&
    [worktree.additions, worktree.deletions, worktree.files].some(
      (value) => value !== undefined && value > 0,
    );
  const content = hasChanges ? receipt(card, worktree) : headline(card);
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="${COLORS.background}"/><g font-kerning="none">${content}</g></svg>`;
}

export function renderPublicSessionCardPng(card: PublicSessionCard): Buffer {
  const svg = renderPublicSessionCardSvg(card);
  return new Resvg(svg, {
    font: {
      loadSystemFonts: false,
      fontFiles: Object.values(cardFonts()).map((font) => font.path),
      defaultFontFamily: "Lato",
    },
  })
    .render()
    .asPng();
}
