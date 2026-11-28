/** DOM builders shared by the Slack plugin page sections. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
) {
  const node = document.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className) {
    node.className = className;
  }
  return node;
}

export function button(text: string, run: () => void, className = "slack-button") {
  const node = el("button", text, className);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}

export function link(text: string, href: string) {
  const node = el("a", text, "slack-link");
  node.href = href;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  return node;
}

export function card(title: string, ...children: Node[]) {
  const node = el("section", undefined, "slack-card");
  node.append(el("h2", title, "slack-card__title"), ...children);
  return node;
}

/** A card with a one-line explanation under its title. */
export function panel(title: string, description: string, ...children: Node[]) {
  return card(title, el("p", description, "slack-card__lede"), ...children);
}

export function facts(rows: ReadonlyArray<readonly [string, string | Node]>) {
  const list = el("dl", undefined, "slack-facts");
  for (const [label, value] of rows) {
    const description = el("dd");
    description.append(value);
    list.append(el("dt", label), description);
  }
  return list;
}

export type Tone = "muted" | "ok" | "warn" | "danger";

export function note(text: string, tone: Tone = "muted") {
  return el("p", text, `slack-note slack-note--${tone}`);
}

export function setNote(node: HTMLElement, text: string, tone: Tone = "muted") {
  node.textContent = text;
  node.className = `slack-note slack-note--${tone}`;
}

export function pill(text: string, tone: Tone) {
  return el("span", text, `slack-pill slack-pill--${tone}`);
}

export function field(label: string, control: HTMLElement, hint?: string) {
  const node = el("label", undefined, "slack-field");
  node.append(el("span", label, "slack-field__label"), control);
  if (hint) {
    node.append(el("span", hint, "slack-field__hint"));
  }
  return node;
}

export function select<T extends string>(
  options: ReadonlyArray<readonly [T, string]>,
  value: T,
): HTMLSelectElement {
  const node = el("select", undefined, "slack-input");
  for (const [optionValue, label] of options) {
    const option = el("option", label);
    option.value = optionValue;
    node.append(option);
  }
  node.value = value;
  return node;
}

export function input(value = "", type = "text", placeholder = "") {
  const node = el("input", undefined, "slack-input");
  node.type = type;
  node.value = value;
  node.placeholder = placeholder;
  node.autocomplete = "off";
  node.spellcheck = false;
  return node;
}

/** A labelled on/off switch row. `read` returns the current state. */
export function toggle(
  title: string,
  description: string,
  checked: boolean,
  onChange?: () => void,
) {
  const row = el("label", undefined, "slack-toggle");
  const text = el("span", undefined, "slack-toggle__text");
  text.append(el("span", title, "slack-toggle__title"));
  if (description) {
    text.append(el("span", description, "slack-toggle__description"));
  }
  const box = el("input", undefined, "slack-toggle__input");
  box.type = "checkbox";
  box.setAttribute("role", "switch");
  box.checked = checked;
  if (onChange) {
    box.addEventListener("change", onChange);
  }
  row.append(text, box, el("span", undefined, "slack-toggle__track"));
  return { node: row, read: () => box.checked, input: box };
}

export type Choice<T extends string> = { value: T; title: string; description?: string };

/** Radio cards: one visible choice per option, each explained in a sentence. */
export function choices<T extends string>(
  name: string,
  options: ReadonlyArray<Choice<T>>,
  value: T,
  onChange?: (value: T) => void,
) {
  const group = el("div", undefined, "slack-choices");
  group.setAttribute("role", "radiogroup");
  let current = value;
  for (const option of options) {
    const item = el("label", undefined, "slack-choice");
    const radio = el("input", undefined, "slack-choice__input");
    radio.type = "radio";
    radio.name = name;
    radio.value = option.value;
    radio.checked = option.value === value;
    radio.addEventListener("change", () => {
      current = option.value;
      onChange?.(option.value);
    });
    const text = el("span", undefined, "slack-choice__text");
    text.append(el("span", option.title, "slack-choice__title"));
    if (option.description) {
      text.append(el("span", option.description, "slack-choice__description"));
    }
    item.append(radio, text);
    group.append(item);
  }
  return { node: group, read: () => current };
}

export function avatar(name: string, url?: string) {
  if (url) {
    const image = el("img", undefined, "slack-avatar");
    image.src = url;
    image.alt = "";
    image.loading = "lazy";
    return image;
  }
  return el("span", (name.replace(/^[@#]/u, "")[0] ?? "?").toUpperCase(), "slack-avatar");
}

/** A compact identity row: avatar, primary label, secondary line, trailing actions. */
export function entity(
  primary: string,
  secondary: string,
  options: { avatarUrl?: string; mark?: string; actions?: Node[] } = {},
) {
  const row = el("li", undefined, "slack-entity");
  const text = el("div", undefined, "slack-entity__text");
  text.append(el("span", primary, "slack-entity__primary"));
  if (secondary) {
    text.append(el("span", secondary, "slack-entity__secondary"));
  }
  const actions = el("div", undefined, "slack-entity__actions");
  actions.append(...(options.actions ?? []));
  row.append(
    options.mark
      ? el("span", options.mark, "slack-avatar slack-avatar--mark")
      : avatar(primary, options.avatarUrl),
    text,
    actions,
  );
  return row;
}

export function stat(label: string, value: string, tone?: Tone) {
  const node = el("div", undefined, "slack-stat");
  node.append(
    el("span", label, "slack-stat__label"),
    el("span", value, `slack-stat__value${tone ? ` slack-tone--${tone}` : ""}`),
  );
  return node;
}

const SVG = "http://www.w3.org/2000/svg";

/** Four-color Slack hash mark, drawn inline so the page needs no image asset. */
export function slackMark(size = 40) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 127 127");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("slack-mark");
  const shapes: Array<[string, string]> = [
    [
      "#E01E5A",
      "M27.2 80c0 7.3-5.9 13.2-13.2 13.2C6.7 93.2.8 87.3.8 80c0-7.3 5.9-13.2 13.2-13.2h13.2V80zm6.6 0c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2v33c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V80z",
    ],
    [
      "#36C5F0",
      "M47 27c-7.3 0-13.2-5.9-13.2-13.2C33.8 6.5 39.7.6 47 .6c7.3 0 13.2 5.9 13.2 13.2V27H47zm0 6.7c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H13.9C6.6 60.1.7 54.2.7 46.9c0-7.3 5.9-13.2 13.2-13.2H47z",
    ],
    [
      "#2EB67D",
      "M99.9 46.9c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H99.9V46.9zm-6.6 0c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V13.8C66.9 6.5 72.8.6 80.1.6c7.3 0 13.2 5.9 13.2 13.2v33.1z",
    ],
    [
      "#ECB22E",
      "M80.1 99.8c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V99.8h13.2zm0-6.6c-7.3 0-13.2-5.9-13.2-13.2 0-7.3 5.9-13.2 13.2-13.2h33.1c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H80.1z",
    ],
  ];
  for (const [fill, d] of shapes) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("fill", fill);
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function relativeTime(timestamp: number | string | null | undefined): string {
  const time = typeof timestamp === "string" ? Date.parse(timestamp) : timestamp;
  if (!time || Number.isNaN(time)) {
    return "Never";
  }
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) {
    return "Just now";
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}
