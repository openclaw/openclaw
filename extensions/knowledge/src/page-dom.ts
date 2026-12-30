import type { FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import { formatSourceDate } from "./temporal.js";
import { icon, type IconName } from "./ui-icons.js";

export type Summary = FeatureOutput<FullOutputContract, "records_detail">["records"][number];
export const isFullSummary = (r: { id: string }): r is Summary =>
  "path" in r && "revision" in r && "lifecycle" in r && "valid" in r;
export type Detail = FeatureOutput<FullOutputContract, "record_detail">;
export type History = FeatureOutput<FullOutputContract, "history">;
export type RecordDetail = NonNullable<Detail["record"]>;
export type ClaimPresentation = {
  record: Omit<NonNullable<Detail["record"]>, "metadata"> & {
    metadata?: Partial<NonNullable<NonNullable<Detail["record"]>["metadata"]>>;
  };
  truncated: boolean;
  evidenceTotal?: number;
  evidenceSourceTotal?: number;
};
export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
) => {
  const n = document.createElement(tag);
  if (text !== undefined) {
    n.textContent = text;
  }
  if (className) {
    n.className = className;
  }
  return n;
};
export const button = (text: string, run: () => void, className = "knowledge-button") => {
  const n = el("button", text, className);
  n.type = "button";
  n.addEventListener("click", run);
  return n;
};
export const chip = (text: string) => el("span", text, "chip knowledge-chip");
export const human = (text: string) => text.replaceAll("_", " ").replaceAll("-", " ");
export const label = (text: string) => human(text).replace(/^./, (c) => c.toUpperCase());
const typeIcons: Record<string, [IconName, string]> = {
  person: ["circleUser", "teal"],
  company: ["box", "blue"],
  organization: ["box", "blue"],
  project: ["kanban", "green"],
  concept: ["spark", "amber"],
  meeting: ["users", "red"],
  email: ["mail", "neutral"],
  source: ["paperclip", "neutral"],
  decision: ["flag", "neutral"],
  commitment: ["listChecks", "neutral"],
  preference: ["star", "neutral"],
  fact: ["info", "neutral"],
  belief: ["brain", "neutral"],
  event: ["calendarClock", "neutral"],
};
export const tile = (type: string, size = 28, kind = "page") => {
  const [glyph, tone] = (Object.hasOwn(typeIcons, type) ? typeIcons[type] : undefined) ?? [
    kind === "relationship" ? "link" : "fileText",
    "neutral",
  ];
  const n = el(
    "span",
    undefined,
    `knowledge-tile knowledge-tone-${tone}${kind === "page" ? "" : " knowledge-tile-plain"}`,
  );
  n.style.setProperty("--tile-size", `${size}px`);
  n.append(icon(glyph, size >= 48 ? 24 : size <= 24 ? 13 : 15));
  return n;
};
export const date = (text: string) => formatSourceDate(text);
export const time = (text: string) =>
  new Date(text).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
export const clock = (text: string) =>
  new Date(text).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
export const versionDate = (text: string, withTime = false) => {
  const day = new Date(text);
  return day.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const }),
    ...(withTime ? { hour: "numeric" as const, minute: "2-digit" as const } : {}),
  });
};
export const dayHeading = (text: string) => {
  const day = new Date(text),
    today = new Date(),
    yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) {
    return t("knowledge.dom.today");
  }
  if (day.toDateString() === yesterday.toDateString()) {
    return t("knowledge.dom.yesterday");
  }
  return day.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const }),
  });
};

export const identificationDetails = (
  context?: string,
  confidence?: { level: string; basis: string },
) => {
  if (!context && !confidence) {
    return undefined;
  }
  const details = el("details", undefined, "knowledge-identification"),
    summary = el("summary", t("knowledge.dom.howIdentified"));
  summary.append(icon("chevronDown", 12));
  details.append(summary);
  if (context) {
    details.append(el("p", context));
  }
  if (confidence) {
    details.append(
      el(
        "p",
        t("knowledge.dom.speakerConfidence", {
          level: confidence.level,
          basis: confidence.basis,
        }),
      ),
    );
  }
  return details;
};

export const disclosureLabel = (closed: string, opened: string) => {
  const control = el("span", undefined, "knowledge-disclosure-label");
  control.append(
    el("span", closed, "knowledge-when-closed"),
    el("span", opened, "knowledge-when-open"),
    icon("chevronDown", 14),
  );
  return control;
};
export const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
export const withoutTitleHeading = (body: string, title: string) => {
  const match = /^\s*#[ \t]+(.+?)[ \t#]*(?:\r?\n|$)/.exec(body);
  return match && match[1]!.trim() === title.trim()
    ? body.slice(match[0].length).replace(/^\s*\n/, "")
    : body;
};
export const longBodyChars = 3000;
export const plainLinks = (text: string) =>
  text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, shown?: string) =>
      (shown ?? target).trim(),
    )
    .trim();
export const fileKind = (e: { mediaType?: string; filename?: string; path: string }) => {
  const kinds: Record<string, string> = {
    "text/plain": t("knowledge.dom.fileKindText"),
    "text/markdown": "Markdown",
    "application/json": "JSON",
    "application/pdf": "PDF",
    "text/html": "HTML",
    "text/csv": "CSV",
  };
  const media = e.mediaType?.split(";")[0]!.trim().toLowerCase();
  return (
    (media && kinds[media]) ??
    (e.filename ?? e.path).split(".").at(-1)?.toUpperCase() ??
    t("knowledge.dom.fileKindOther")
  );
};
export const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function attachMenu(trigger: HTMLButtonElement, menu: HTMLElement) {
  trigger.setAttribute("aria-haspopup", "menu");
  menu.setAttribute("role", "menu");
  menu.popover = "auto";
  trigger.addEventListener("click", () => {
    menu.togglePopover();
    if (!menu.matches(":popover-open")) {
      return;
    }
    const box = trigger.getBoundingClientRect(),
      width = Math.min(300, window.innerWidth - 16);
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8))}px`;
    const below = box.bottom + 4,
      height = menu.offsetHeight;
    menu.style.top = `${below + height > window.innerHeight - 8 ? Math.max(8, box.top - height - 4) : below}px`;
    (
      menu.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
      menu.querySelector<HTMLButtonElement>("button:not(:disabled)")
    )?.focus();
  });
  menu.addEventListener("keydown", (event) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")],
      at = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    }
  });
  menu.addEventListener("toggle", (event) => {
    if (event.newState === "closed" && menu.contains(document.activeElement)) {
      trigger.focus();
    }
  });
}

export function choice(
  type: "checkbox" | "radio",
  id: string,
  title: string,
  note: string,
  disabled: boolean,
  onChange: (checked: boolean) => void,
  checked = false,
  name?: string,
) {
  const row = el("label", undefined, "knowledge-choice"),
    input = el("input");
  input.type = type;
  input.id = id;
  input.disabled = disabled;
  input.checked = checked;
  if (name) {
    input.name = name;
  }
  input.addEventListener("change", () => onChange(input.checked));
  const copy = el("span");
  copy.append(el("span", title), el("small", note));
  row.append(input, copy);
  return row;
}
