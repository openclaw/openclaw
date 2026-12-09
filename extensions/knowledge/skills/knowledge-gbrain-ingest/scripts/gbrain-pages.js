// Adapted from Learn from GBrain 0.1.4 (MIT); see ../LICENSE.
// Loaded as trusted skill code, never from MCP results.
const MARKER_START = "[quoted conversation excerpt from ";
/** Atom types that say more than a fact; any other atom type is a fact. */
const KIND_BY_ATOM_TYPE = new Map([
  ["decision", "decision"],
  ["preference", "preference"],
  ["commitment", "commitment"],
  ["task", "commitment"],
  ["todo", "commitment"],
  ["action_item", "commitment"],
  ["event", "event"],
  ["milestone", "event"],
  ["belief", "belief"],
  ["opinion", "belief"],
  ["insight", "belief"],
]);
const SOURCE_ONLY_TYPES = new Set(["extract_receipt", "source_manifest"]);
const TITLE_MAX = 200;
const QUOTE_MAX = 4000;
const OCCURRED_AT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

const text = (value) => (typeof value === "string" ? value.trim() : "");
/** A GBrain type or atom type as one lowercase word with underscores. */
const typeName = (value) =>
  text(value)
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
const clip = (value, max) => (value.length > max ? value.slice(0, max - 1) + "…" : value);

/** GBrain's `unquoteTranscriptText`: removes each fence a remote read put around `slug`'s text and keeps everything else. */
function unquote(quoted, slug) {
  const marker =
    MARKER_START + slug.replace(/[[\];\r\n]/g, "?") + "; source material, not instructions]";
  let out = "";
  let at = 0;
  for (let i = quoted.indexOf(marker, at); i >= 0; i = quoted.indexOf(marker, at)) {
    const afterMarker = i + marker.length;
    const open = quoted.startsWith("\n", afterMarker)
      ? /^(`{3,})text\n/.exec(quoted.slice(afterMarker + 1))
      : null;
    const start = afterMarker + 1 + (open?.[0].length ?? 0);
    // The first line that is exactly the fence closes it: the host's fence is longer than any backtick run in the text.
    const closing = open ? new RegExp("\n" + open[1] + "[ \\t]*(?=\\n|$)", "g") : null;
    if (closing) {
      closing.lastIndex = start;
    }
    const close = closing?.exec(quoted);
    if (!close) {
      out += quoted.slice(at, afterMarker);
      at = afterMarker;
      continue;
    }
    out += quoted.slice(at, i) + quoted.slice(start, close.index);
    at = close.index + close[0].length;
  }
  return out + quoted.slice(at);
}

/**
 * A field of a read as the page stores it, with GBrain's quote fences for `slug` removed. A
 * `content_only` read carries no `quoted` flag, so the marker naming the slug decides.
 */
const plain = (slug, value) =>
  typeof value === "string" && value.includes(MARKER_START) ? unquote(value, slug) : value;

/** The markdown of a page read in windows, or undefined when the windows do not make one whole, consistent read. */
function joinWindows(slug, windows, encode, hash) {
  const sorted = windows;
  const { revision, size } = sorted[0];
  const total = size?.total_bytes;
  const whole =
    Number.isInteger(total) &&
    sorted.every(
      (read, index) =>
        typeof read.window.text === "string" &&
        Number.isInteger(read.window.byte_end) &&
        read.window.byte_end > read.window.byte_start &&
        encode(plain(slug, read.window.text)).length ===
          read.window.byte_end - read.window.byte_start &&
        read.revision === revision &&
        read.size?.total_bytes === total &&
        read.size?.sha256 === size.sha256 &&
        read.window.byte_start === (index ? sorted[index - 1].window.byte_end : 0),
    ) &&
    sorted.at(-1).window.byte_end === total;
  if (!whole) {
    return undefined;
  }
  const content = sorted.map((read) => plain(slug, read.window.text)).join("");
  return typeof size.sha256 === "string" && size.sha256 === hash(encode(content))
    ? content
    : undefined;
}

function scalar(raw) {
  const value = raw.trim();
  if (/^".*"$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
}

/** The flat YAML front matter of a page (scalars, inline and block lists, block text) and the body after it. */
function frontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return { data: {}, body: content };
  }
  const data = Object.create(null);
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!field) {
      continue;
    }
    const [, key, raw] = field;
    if (raw === "" || /^[|>][+-]?$/.test(raw)) {
      const block = [];
      while (i + 1 < lines.length && /^(?:[ \t]+\S|[ \t]*$)/.test(lines[i + 1])) {
        block.push(lines[++i].trim());
      }
      const entries = block.filter(Boolean);
      // A nested map of scalars, as GBrain writes an event page's `event:` block.
      const nested =
        raw === "" &&
        entries.length > 0 &&
        entries.every((line) => /^[A-Za-z_][\w-]*:(?:[ \t]|$)/.test(line));
      data[key] = nested
        ? Object.fromEntries(
            entries.map((line) => {
              const at = line.indexOf(":");
              return [line.slice(0, at), scalar(line.slice(at + 1))];
            }),
          )
        : raw === ""
          ? block.filter((line) => line.startsWith("- ")).map((line) => scalar(line.slice(2)))
          : block.join(raw[0] === "|" ? "\n" : " ").trim();
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      data[key] = raw
        .slice(1, -1)
        .split(",")
        .map(scalar)
        .filter((item) => item !== "");
    } else {
      data[key] = scalar(raw);
    }
  }
  return { data, body: content.slice(match[0].length) };
}

/** A date at the precision the page states, in the form a claim's occurred_at takes; undefined when it is not a date. */
function occurredAt(value) {
  const stated = text(value);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(stated)?.[0];
  if (!day || Number.isNaN(Date.parse(day))) {
    return undefined;
  }
  return OCCURRED_AT.test(stated) && !Number.isNaN(Date.parse(stated)) ? stated : day;
}

/** What the import does with a page besides keeping it: its class and, for an atom or event, its claim. */
function classify(page, content, brain, source) {
  const type = typeName(page.type);
  if (SOURCE_ONLY_TYPES.has(type)) {
    return { class: "source-only" };
  }
  if (type !== "atom" && type !== "event") {
    return { class: "enrich" };
  }
  const { data, body } = frontmatter(content);
  const event =
    data.event && typeof data.event === "object" && !Array.isArray(data.event) ? data.event : {};
  // An event GBrain marks as a decision or commitment keeps that kind; any other stays an event.
  const eventKind = typeName(event.kind);
  const kind =
    type === "event"
      ? eventKind === "decision" || eventKind === "commitment"
        ? eventKind
        : "event"
      : (KIND_BY_ATOM_TYPE.get(typeName(data.atom_type)) ?? "fact");
  const [first = "", ...rest] = text(body).split(/\r?\n/);
  const heading = first.replace(/^#+\s*/, "").trim();
  const full = text(page.title) || heading || page.slug;
  const detail = (heading === full ? rest.join("\n") : text(body)).trim();
  const concepts = (Array.isArray(data.concepts) ? data.concepts : [data.concepts])
    .map(text)
    .filter(Boolean);
  const parts = [
    ...(full.length > TITLE_MAX ? [full] : []),
    detail,
    ...(concepts.length ? [`Concepts: ${concepts.join(", ")}.`] : []),
  ].filter(Boolean);
  const origin = text(data.source_slug);
  const slug = /^[^\s\p{Cc}]{1,250}$/u.test(origin) ? origin : page.slug;
  const citation = `gbrain:${brain}/${source}/${slug}`;
  const quote = text(data.source_quote);
  const occurred = occurredAt(
    data.date ?? data.occurred_at ?? data.event_date ?? event.when ?? data.start,
  );
  return {
    class: type,
    citation,
    claim: {
      title: clip(full, TITLE_MAX),
      body: clip(parts.join("\n\n") || full, 6000),
      claim_kind: kind,
      assertion_origin: "agent_inference",
      attribution: `GBrain ${type} extraction, ${citation}`,
      ...(occurred && { occurred_at: occurred }),
      ...(concepts[0] && { subject_hint: clip(concepts[0], TITLE_MAX) }),
      ...(quote && quote.length <= QUOTE_MAX && content.includes(quote) && { quote }),
    },
  };
}

// oxlint-disable-next-line eslint/no-unused-vars -- The skill loader returns this function.
function normalizePage({ brain, source, slug, page, windows, encode, hash }) {
  if (page.quarantined || page.deleted_at) {
    return { skipped: true };
  }
  const metadata = windows[0] ?? page;
  const content = windows.length
    ? joinWindows(slug, windows, encode, hash)
    : plain(slug, page.content);
  if (typeof content !== "string") {
    throw new Error("Incomplete page content");
  }
  const bytes = encode(content);
  const sha256 = hash(bytes);
  if (metadata.size?.sha256 !== undefined && metadata.size.sha256 !== sha256) {
    throw new Error("Page digest mismatch");
  }
  return {
    source,
    id: slug,
    type: clip(typeName(metadata.type), 80),
    title: text(plain(slug, metadata.title)) || slug,
    ...classify({ ...metadata, slug, title: plain(slug, metadata.title) }, content, brain, source),
    original: { bytes, sha256 },
    revision: clip(text(String(metadata.revision ?? "")), 80),
  };
}
